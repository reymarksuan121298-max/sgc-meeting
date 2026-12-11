export interface MediaDeviceListResult {
  audioInputs: MediaDeviceInfo[];
  videoInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
}

export interface AcquireMediaOptions {
  audio?: boolean;
  video?: boolean;
  audioDeviceId?: string;
  videoDeviceId?: string;
}

export interface AcquireMediaResult {
  stream: MediaStream | null;
  audioEnabled: boolean;
  videoEnabled: boolean;
  error: string | null;
}

function buildAudioConstraint(options: AcquireMediaOptions): boolean | MediaTrackConstraints {
  if (options.audio === false) {
    return false;
  }
  if (options.audioDeviceId) {
    return {
      deviceId: { exact: options.audioDeviceId },
      echoCancellation: true,
      noiseSuppression: true,
    };
  }
  return {
    echoCancellation: true,
    noiseSuppression: true,
  };
}

function buildVideoConstraint(options: AcquireMediaOptions): boolean | MediaTrackConstraints {
  if (options.video === false) {
    return false;
  }
  if (options.videoDeviceId) {
    return {
      deviceId: { exact: options.videoDeviceId },
      width: { ideal: 1280 },
      height: { ideal: 720 },
      frameRate: { ideal: 30 },
    };
  }
  return {
    width: { ideal: 1280 },
    height: { ideal: 720 },
    frameRate: { ideal: 30 },
  };
}

export async function acquireLocalMedia(
  options: AcquireMediaOptions = {},
): Promise<AcquireMediaResult> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== 'function'
  ) {
    return {
      stream: null,
      audioEnabled: false,
      videoEnabled: false,
      error: 'Media devices API is unavailable in this browser context.',
    };
  }

  const wantAudio = options.audio !== false;
  const wantVideo = options.video !== false;

  if (!wantAudio && !wantVideo) {
    return {
      stream: null,
      audioEnabled: false,
      videoEnabled: false,
      error: null,
    };
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: buildAudioConstraint(options),
      video: buildVideoConstraint(options),
    });
    return {
      stream,
      audioEnabled: stream.getAudioTracks().length > 0,
      videoEnabled: stream.getVideoTracks().length > 0,
      error: null,
    };
  } catch (primaryErr) {
    // Attempt audio-only fallback when camera fails or is unavailable
    if (wantAudio && wantVideo) {
      try {
        const audioStream = await navigator.mediaDevices.getUserMedia({
          audio: buildAudioConstraint(options),
          video: false,
        });
        return {
          stream: audioStream,
          audioEnabled: audioStream.getAudioTracks().length > 0,
          videoEnabled: false,
          error: primaryErr instanceof Error ? primaryErr.message : 'Camera unavailable; joined with audio only.',
        };
      } catch {
        // Continue to trackless fallback
      }
    }

    return {
      stream: null,
      audioEnabled: false,
      videoEnabled: false,
      error:
        primaryErr instanceof Error
          ? primaryErr.message
          : 'Unable to access microphone or camera; joined in listen-only mode.',
    };
  }
}

export async function acquireScreenShare(): Promise<MediaStream> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getDisplayMedia !== 'function'
  ) {
    throw new Error('Screen sharing is not supported in this browser.');
  }

  return navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: false,
  });
}

export async function enumerateMediaDevices(): Promise<MediaDeviceListResult> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.enumerateDevices !== 'function'
  ) {
    return {
      audioInputs: [],
      videoInputs: [],
      audioOutputs: [],
    };
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return {
      audioInputs: devices.filter((d) => d.kind === 'audioinput'),
      videoInputs: devices.filter((d) => d.kind === 'videoinput'),
      audioOutputs: devices.filter((d) => d.kind === 'audiooutput'),
    };
  } catch {
    return {
      audioInputs: [],
      videoInputs: [],
      audioOutputs: [],
    };
  }
}

export function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) {
    return;
  }
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Ignore track stop errors during cleanup
    }
  }
}
