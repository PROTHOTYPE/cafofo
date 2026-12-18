use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Condvar, Mutex};

use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, SampleFormat, Stream, StreamConfig};
use ringbuf::traits::{Producer, Split};
use ringbuf::{HeapCons, HeapProd, HeapRb};
use rubato::{
    Resampler, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction,
};
use serde::{Deserialize, Serialize};

use crate::{
    compute_rms_i16, normalized_f32_to_i16, AudioDeviceInfo, AudioDirection, AudioEngineError,
    AudioMetrics, NoiseSuppressor, DENOISE_FRAME_SIZE, PCM_SCALE, TARGET_SAMPLE_RATE_HZ,
};

const MIC_RING_CAPACITY_SAMPLES: usize = TARGET_SAMPLE_RATE_HZ as usize; // 1s buffer at 48 kHz
const RESAMPLER_INPUT_CHUNK: usize = 480;
/// 10 ms frame => 18 frames = 180 ms hold before release starts.
const VAD_GATE_HOLD_FRAMES: u16 = 18;
/// Smooth per-sample attack (~5 ms = 240 samples) & release (~80 ms = 3840 samples).
const GATE_ATTACK_STEP: f32 = 1.0 / 240.0;
const GATE_RELEASE_STEP: f32 = 1.0 / 3840.0;
/// High-energy speech safety threshold so sudden loud voice opens the gate immediately.
const RAW_RMS_SAFETY_OPEN: f32 = 0.08;

fn default_vad_gate_threshold() -> f32 {
    0.35
}

fn default_input_gain() -> f32 {
    1.0
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MicrophoneConfig {
    pub device_id: Option<String>,
    pub noise_suppression: bool,
    #[serde(default = "default_vad_gate_threshold")]
    pub vad_gate_threshold: f32,
    #[serde(default = "default_input_gain")]
    pub input_gain: f32,
}

impl Default for MicrophoneConfig {
    fn default() -> Self {
        Self {
            device_id: None,
            noise_suppression: true,
            vad_gate_threshold: default_vad_gate_threshold(),
            input_gain: default_input_gain(),
        }
    }
}

/// Enumerates available audio input devices using `cpal`.
pub fn list_input_devices() -> Result<Vec<AudioDeviceInfo>, AudioEngineError> {
    let host = cpal::default_host();
    let default_name = host.default_input_device().and_then(|d| d.name().ok());

    let devices = host
        .input_devices()
        .map_err(|e| AudioEngineError::Backend(format!("failed to enumerate input devices: {e}")))?;

    let mut result = Vec::new();
    for (idx, device) in devices.enumerate() {
        let name = device
            .name()
            .unwrap_or_else(|_| format!("Input Device #{idx}"));
        let default_cfg = device.default_input_config().ok();
        let sample_rate = default_cfg
            .as_ref()
            .map(|c| c.sample_rate().0)
            .unwrap_or(TARGET_SAMPLE_RATE_HZ);
        let channels = default_cfg.as_ref().map(|c| c.channels()).unwrap_or(1);

        result.push(AudioDeviceInfo {
            id: name.clone(),
            is_default: default_name.as_deref() == Some(name.as_str()),
            name,
            direction: AudioDirection::Input,
            sample_rate,
            channels,
        });
    }

    Ok(result)
}

pub struct MicrophoneCapture {
    _stream: Stream,
    pub consumer: HeapCons<i16>,
    pub data_ready: Arc<(Mutex<()>, Condvar)>,
    pub metrics: Arc<AudioMetrics>,
    rnnoise_enabled: Arc<AtomicBool>,
    muted: Arc<AtomicBool>,
    vad_gate_threshold_bits: Arc<AtomicU32>,
    input_gain_bits: Arc<AtomicU32>,
}

impl MicrophoneCapture {
    pub fn start(config: MicrophoneConfig) -> Result<Self, AudioEngineError> {
        let host = cpal::default_host();
        let device = select_input_device(&host, config.device_id.as_deref())?;

        let supported = device
            .default_input_config()
            .map_err(|e| AudioEngineError::Backend(format!("default_input_config failed: {e}")))?;

        let sample_format = supported.sample_format();
        let stream_config: StreamConfig = supported.into();
        let input_rate = stream_config.sample_rate.0;
        let channels = usize::from(stream_config.channels.max(1));

        let rb = HeapRb::<i16>::new(MIC_RING_CAPACITY_SAMPLES);
        let (producer, consumer) = rb.split();
        let data_ready = Arc::new((Mutex::new(()), Condvar::new()));

        let metrics = AudioMetrics::new();
        let rnnoise_enabled = Arc::new(AtomicBool::new(config.noise_suppression));
        let muted = Arc::new(AtomicBool::new(false));
        let vad_gate_threshold_bits = Arc::new(AtomicU32::new(
            config.vad_gate_threshold.clamp(0.0, 0.95).to_bits(),
        ));
        let input_gain_bits = Arc::new(AtomicU32::new(
            config.input_gain.clamp(0.0, 2.0).to_bits(),
        ));

        let mut processor = MicDspPipeline::new(
            input_rate,
            producer,
            Arc::clone(&data_ready),
            Arc::clone(&metrics),
            Arc::clone(&rnnoise_enabled),
            Arc::clone(&muted),
            Arc::clone(&vad_gate_threshold_bits),
            Arc::clone(&input_gain_bits),
        )?;

        let err_fn = |err: cpal::StreamError| {
            tracing::error!(%err, "microphone capture stream error");
        };

        let stream = match sample_format {
            SampleFormat::F32 => device.build_input_stream(
                &stream_config,
                move |data: &[f32], _| processor.push_interleaved_f32(data, channels),
                err_fn,
                None,
            ),
            SampleFormat::I16 => device.build_input_stream(
                &stream_config,
                move |data: &[i16], _| processor.push_interleaved_i16(data, channels),
                err_fn,
                None,
            ),
            SampleFormat::U16 => device.build_input_stream(
                &stream_config,
                move |data: &[u16], _| processor.push_interleaved_u16(data, channels),
                err_fn,
                None,
            ),
            other => {
                return Err(AudioEngineError::Backend(format!(
                    "unsupported cpal sample format: {other:?}"
                )));
            }
        }
        .map_err(|e| AudioEngineError::Backend(format!("failed to build input stream: {e}")))?;

        stream
            .play()
            .map_err(|e| AudioEngineError::Backend(format!("failed to start input stream: {e}")))?;

        Ok(Self {
            _stream: stream,
            consumer,
            data_ready,
            metrics,
            rnnoise_enabled,
            muted,
            vad_gate_threshold_bits,
            input_gain_bits,
        })
    }

    pub fn set_noise_suppression(&self, enabled: bool) {
        self.rnnoise_enabled.store(enabled, Ordering::Relaxed);
    }

    pub fn set_muted(&self, muted: bool) {
        self.muted.store(muted, Ordering::Relaxed);
        self.metrics.set_muted(muted);
    }

    pub fn set_vad_gate_threshold(&self, threshold: f32) {
        self.vad_gate_threshold_bits
            .store(threshold.clamp(0.0, 0.95).to_bits(), Ordering::Relaxed);
    }

    pub fn set_input_gain(&self, gain: f32) {
        self.input_gain_bits
            .store(gain.clamp(0.0, 2.0).to_bits(), Ordering::Relaxed);
    }
}

fn select_input_device(
    host: &cpal::Host,
    device_id: Option<&str>,
) -> Result<Device, AudioEngineError> {
    if let Some(target_id) = device_id {
        let mut devices = host
            .input_devices()
            .map_err(|e| AudioEngineError::Backend(format!("input_devices failed: {e}")))?;
        if let Some(found) = devices.find(|d| d.name().ok().as_deref() == Some(target_id)) {
            return Ok(found);
        }
        // Fallback: try case-insensitive substring match when WebView2/cpal labels differ slightly
        let target_lower = target_id.trim().to_ascii_lowercase();
        let mut devices_retry = host
            .input_devices()
            .map_err(|e| AudioEngineError::Backend(format!("input_devices failed: {e}")))?;
        if let Some(found) = devices_retry.find(|d| {
            d.name()
                .ok()
                .map(|n| n.trim().to_ascii_lowercase())
                .is_some_and(|n| n == target_lower || n.contains(&target_lower) || target_lower.contains(&n))
        }) {
            return Ok(found);
        }
        return Err(AudioEngineError::DeviceNotFound(target_id.to_string()));
    }

    host.default_input_device()
        .ok_or(AudioEngineError::NoStreamConfig)
}

/// Zero-allocation real-time microphone DSP pipeline:
/// `cpal` -> optional `rubato` resample to 48 kHz -> `nnnoiseless` RNNoise -> smooth VAD Noise Gate -> `ringbuf`.
struct MicDspPipeline {
    resampler: Option<SincFixedIn<f32>>,
    resampler_in_buf: Vec<f32>,
    resampler_in_read: usize,
    resampler_out_buf: [Vec<f32>; 1],
    frame_48k_buf: Vec<f32>,
    frame_48k_read: usize,
    denoiser: NoiseSuppressor,
    scaled_in: [f32; DENOISE_FRAME_SIZE],
    scaled_out: [f32; DENOISE_FRAME_SIZE],
    pcm_out: [i16; DENOISE_FRAME_SIZE],
    producer: HeapProd<i16>,
    data_ready: Arc<(Mutex<()>, Condvar)>,
    metrics: Arc<AudioMetrics>,
    rnnoise_enabled: Arc<AtomicBool>,
    muted: Arc<AtomicBool>,
    vad_gate_threshold_bits: Arc<AtomicU32>,
    input_gain_bits: Arc<AtomicU32>,
    gate_gain: f32,
    gate_hold_remaining: u16,
}

impl MicDspPipeline {
    #[allow(clippy::too_many_arguments)]
    fn new(
        input_rate: u32,
        producer: HeapProd<i16>,
        data_ready: Arc<(Mutex<()>, Condvar)>,
        metrics: Arc<AudioMetrics>,
        rnnoise_enabled: Arc<AtomicBool>,
        muted: Arc<AtomicBool>,
        vad_gate_threshold_bits: Arc<AtomicU32>,
        input_gain_bits: Arc<AtomicU32>,
    ) -> Result<Self, AudioEngineError> {
        let (resampler, max_out_frames) = if input_rate != TARGET_SAMPLE_RATE_HZ {
            let params = SincInterpolationParameters {
                sinc_len: 128,
                f_cutoff: 0.95,
                interpolation: SincInterpolationType::Linear,
                oversampling_factor: 128,
                window: WindowFunction::BlackmanHarris2,
            };
            let ratio = f64::from(TARGET_SAMPLE_RATE_HZ) / f64::from(input_rate);
            let r = SincFixedIn::<f32>::new(ratio, 2.0, params, RESAMPLER_INPUT_CHUNK, 1).map_err(
                |e| AudioEngineError::Backend(format!("failed to create rubato resampler: {e}")),
            )?;
            let out_max = r.output_frames_max();
            (Some(r), out_max)
        } else {
            (None, 0)
        };

        Ok(Self {
            resampler,
            resampler_in_buf: Vec::with_capacity(RESAMPLER_INPUT_CHUNK * 8),
            resampler_in_read: 0,
            resampler_out_buf: [vec![0.0; max_out_frames]],
            frame_48k_buf: Vec::with_capacity(DENOISE_FRAME_SIZE * 8),
            frame_48k_read: 0,
            denoiser: NoiseSuppressor::new(),
            scaled_in: [0.0; DENOISE_FRAME_SIZE],
            scaled_out: [0.0; DENOISE_FRAME_SIZE],
            pcm_out: [0; DENOISE_FRAME_SIZE],
            producer,
            data_ready,
            metrics,
            rnnoise_enabled,
            muted,
            vad_gate_threshold_bits,
            input_gain_bits,
            gate_gain: 0.0,
            gate_hold_remaining: 0,
        })
    }

    fn push_interleaved_f32(&mut self, data: &[f32], channels: usize) {
        let inv_ch = 1.0 / channels as f32;
        for frame in data.chunks_exact(channels) {
            let mono = frame.iter().copied().sum::<f32>() * inv_ch;
            self.push_mono_sample(mono);
        }
        self.process_ready_frames();
    }

    fn push_interleaved_i16(&mut self, data: &[i16], channels: usize) {
        let inv_ch = 1.0 / channels as f32;
        for frame in data.chunks_exact(channels) {
            let mono = frame
                .iter()
                .map(|&s| f32::from(s) / PCM_SCALE)
                .sum::<f32>()
                * inv_ch;
            self.push_mono_sample(mono);
        }
        self.process_ready_frames();
    }

    fn push_interleaved_u16(&mut self, data: &[u16], channels: usize) {
        let inv_ch = 1.0 / channels as f32;
        for frame in data.chunks_exact(channels) {
            let mono = frame
                .iter()
                .map(|&s| (f32::from(s) - 32768.0) / PCM_SCALE)
                .sum::<f32>()
                * inv_ch;
            self.push_mono_sample(mono);
        }
        self.process_ready_frames();
    }

    #[inline]
    fn push_mono_sample(&mut self, sample: f32) {
        if self.resampler.is_some() {
            self.resampler_in_buf.push(sample);
        } else {
            self.frame_48k_buf.push(sample);
        }
    }

    fn process_ready_frames(&mut self) {
        // 1. Zero-allocation resampling using pre-allocated output buffer
        if let Some(resampler) = self.resampler.as_mut() {
            let mut needed = resampler.input_frames_next();
            while self.resampler_in_buf.len() - self.resampler_in_read >= needed {
                let slice =
                    &self.resampler_in_buf[self.resampler_in_read..self.resampler_in_read + needed];
                let waves_in = [slice];
                if let Ok((_, out_len)) =
                    resampler.process_into_buffer(&waves_in, &mut self.resampler_out_buf, None)
                {
                    self.frame_48k_buf
                        .extend_from_slice(&self.resampler_out_buf[0][..out_len]);
                }
                self.resampler_in_read += needed;
                needed = resampler.input_frames_next();
            }
            compact_buffer(&mut self.resampler_in_buf, &mut self.resampler_in_read);
        }

        let is_muted = self.muted.load(Ordering::Relaxed);
        let use_rnnoise = self.rnnoise_enabled.load(Ordering::Relaxed);
        let vad_threshold = f32::from_bits(self.vad_gate_threshold_bits.load(Ordering::Relaxed));
        let input_gain = f32::from_bits(self.input_gain_bits.load(Ordering::Relaxed));

        // 2. Zero-allocation 10 ms frame processing
        let mut pushed_any = false;
        while self.frame_48k_buf.len() - self.frame_48k_read >= DENOISE_FRAME_SIZE {
            let start = self.frame_48k_read;
            let end = start + DENOISE_FRAME_SIZE;
            self.frame_48k_read = end;

            if is_muted {
                self.gate_gain = 0.0;
                self.gate_hold_remaining = 0;
                self.pcm_out.fill(0);
                self.metrics.set_levels(0.0, 0.0);
                let _ = self.producer.push_slice(&self.pcm_out);
                pushed_any = true;
                continue;
            }

            let vad = if use_rnnoise {
                let mut sum_sq = 0.0f32;
                for (dst, &src) in self
                    .scaled_in
                    .iter_mut()
                    .zip(self.frame_48k_buf[start..end].iter())
                {
                    sum_sq += src * src;
                    *dst = (src * PCM_SCALE).clamp(i16::MIN as f32, i16::MAX as f32);
                }
                let raw_rms = (sum_sq / DENOISE_FRAME_SIZE as f32).sqrt();

                let vad = self
                    .denoiser
                    .process_scaled_frame(&self.scaled_in, &mut self.scaled_out)
                    .unwrap_or(0.0);

                // Smooth VAD Noise Gate (bypass when threshold <= 0.01)
                let gate_enabled = vad_threshold > 0.01;
                let speech_detected =
                    !gate_enabled || vad >= vad_threshold || raw_rms >= RAW_RMS_SAFETY_OPEN;
                if speech_detected {
                    self.gate_hold_remaining = VAD_GATE_HOLD_FRAMES;
                } else if self.gate_hold_remaining > 0 {
                    self.gate_hold_remaining -= 1;
                }
                let gate_open = !gate_enabled || self.gate_hold_remaining > 0;

                for (dst, &src) in self.pcm_out.iter_mut().zip(self.scaled_out.iter()) {
                    if !gate_enabled {
                        self.gate_gain = 1.0;
                    } else if gate_open {
                        self.gate_gain = (self.gate_gain + GATE_ATTACK_STEP).min(1.0);
                    } else {
                        self.gate_gain = (self.gate_gain - GATE_RELEASE_STEP).max(0.0);
                    }
                    let sample = src * self.gate_gain * input_gain;
                    *dst = sample.clamp(i16::MIN as f32, i16::MAX as f32) as i16;
                }
                vad
            } else {
                self.gate_gain = 1.0;
                self.gate_hold_remaining = 0;
                for (dst, &src) in self
                    .pcm_out
                    .iter_mut()
                    .zip(self.frame_48k_buf[start..end].iter())
                {
                    *dst = normalized_f32_to_i16(src * input_gain);
                }
                0.0
            };

            let rms = compute_rms_i16(&self.pcm_out);
            self.metrics.set_levels(rms, vad);
            let _ = self.producer.push_slice(&self.pcm_out);
            pushed_any = true;
        }

        if pushed_any {
            self.data_ready.1.notify_one();
        }

        compact_buffer(&mut self.frame_48k_buf, &mut self.frame_48k_read);
    }
}

#[inline]
fn compact_buffer(buf: &mut Vec<f32>, read_idx: &mut usize) {
    if *read_idx == 0 {
        return;
    }
    let remaining = buf.len().saturating_sub(*read_idx);
    if remaining == 0 {
        buf.clear();
    } else {
        buf.copy_within(*read_idx.., 0);
        buf.truncate(remaining);
    }
    *read_idx = 0;
}

#[cfg(test)]
mod tests {
    use super::*;
    use ringbuf::traits::Observer;

    #[test]
    fn dsp_pipeline_processes_48k_and_44k1_without_unbounded_buffers() {
        for input_rate in [48_000u32, 44_100u32] {
            let rb = HeapRb::<i16>::new(MIC_RING_CAPACITY_SAMPLES);
            let (producer, consumer) = rb.split();
            let metrics = AudioMetrics::new();
            let rnnoise = Arc::new(AtomicBool::new(true));
            let muted = Arc::new(AtomicBool::new(false));
            let gate = Arc::new(AtomicU32::new(0.35f32.to_bits()));
            let gain = Arc::new(AtomicU32::new(1.0f32.to_bits()));

            let data_ready = Arc::new((Mutex::new(()), Condvar::new()));
            let mut dsp = MicDspPipeline::new(
                input_rate,
                producer,
                data_ready,
                metrics,
                rnnoise,
                muted,
                gate,
                gain,
            )
            .expect("pipeline init");

            // Push 200 ms of stereo 440 Hz tone
            let frames = (input_rate / 5) as usize;
            let mut stereo = Vec::with_capacity(frames * 2);
            for i in 0..frames {
                let s = (2.0 * std::f32::consts::PI * 440.0 * (i as f32) / input_rate as f32)
                    .sin()
                    * 0.2;
                stereo.push(s);
                stereo.push(s);
            }
            dsp.push_interleaved_f32(&stereo, 2);

            assert!(
                consumer.occupied_len() >= DENOISE_FRAME_SIZE * 10,
                "expected >= 10 frames at rate {input_rate}, got {} samples",
                consumer.occupied_len()
            );
            assert!(dsp.frame_48k_buf.len() < DENOISE_FRAME_SIZE);
            assert_eq!(dsp.frame_48k_read, 0);
        }
    }

    #[test]
    fn dsp_pipeline_silences_when_muted_and_gates_silence() {
        let rb = HeapRb::<i16>::new(MIC_RING_CAPACITY_SAMPLES);
        let (producer, mut consumer) = rb.split();
        let metrics = AudioMetrics::new();
        let rnnoise = Arc::new(AtomicBool::new(true));
        let muted = Arc::new(AtomicBool::new(true));
        let gate = Arc::new(AtomicU32::new(0.5f32.to_bits()));
        let gain = Arc::new(AtomicU32::new(1.0f32.to_bits()));

        let data_ready = Arc::new((Mutex::new(()), Condvar::new()));
        let mut dsp = MicDspPipeline::new(
            48_000,
            producer,
            data_ready,
            Arc::clone(&metrics),
            rnnoise,
            Arc::clone(&muted),
            gate,
            gain,
        )
        .expect("pipeline init");

        let loud = vec![0.4f32; DENOISE_FRAME_SIZE * 2];
        dsp.push_interleaved_f32(&loud, 1);

        let mut out = vec![1i16; DENOISE_FRAME_SIZE * 2];
        let popped = ringbuf::traits::Consumer::pop_slice(&mut consumer, &mut out);
        assert_eq!(popped, DENOISE_FRAME_SIZE * 2);
        assert!(out.iter().all(|&s| s == 0));
        assert_eq!(metrics.rms(), 0.0);
    }
}
