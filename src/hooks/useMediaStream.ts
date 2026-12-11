import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  acquireLocalMedia,
  enumerateMediaDevices,
  stopMediaStream,
  type AcquireMediaOptions,
  type AcquireMediaResult,
  type MediaDeviceListResult,
} from '../lib/webrtc/mediaDevices';

const EMPTY_DEVICES: MediaDeviceListResult = {
  audioInputs: [],
  videoInputs: [],
  audioOutputs: [],
};

export interface UseMediaStreamReturn {
  stream: MediaStream | null;
  audioEnabled: boolean;
  videoEnabled: boolean;
  audioDeviceId: string;
  videoDeviceId: string;
  devices: MediaDeviceListResult;
  isInitializing: boolean;
  mediaError: string | null;
  initMedia: (options?: AcquireMediaOptions) => Promise<AcquireMediaResult>;
  waitForSettled: () => Promise<{
    stream: MediaStream | null;
    audioEnabled: boolean;
    videoEnabled: boolean;
  }>;
  toggleAudio: (next?: boolean) => Promise<boolean>;
  toggleVideo: (next?: boolean) => Promise<boolean>;
  setAudioEnabledDirect: (enabled: boolean) => void;
  setVideoEnabledDirect: (enabled: boolean) => void;
  selectAudioDevice: (deviceId: string) => Promise<MediaStream | null>;
  selectVideoDevice: (deviceId: string) => Promise<MediaStream | null>;
  refreshDevices: () => Promise<MediaDeviceListResult>;
  getStream: () => MediaStream | null;
  stopAll: () => void;
}

export function useMediaStream(): UseMediaStreamReturn {
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [audioEnabled, setAudioEnabled] = useState(true);
  const [videoEnabled, setVideoEnabled] = useState(true);
  const [audioDeviceId, setAudioDeviceId] = useState('');
  const [videoDeviceId, setVideoDeviceId] = useState('');
  const [devices, setDevices] = useState<MediaDeviceListResult>(EMPTY_DEVICES);
  const [isInitializing, setIsInitializing] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const audioEnabledRef = useRef(true);
  const videoEnabledRef = useRef(true);
  const audioDeviceIdRef = useRef('');
  const videoDeviceIdRef = useRef('');
  const initPromiseRef = useRef<Promise<AcquireMediaResult> | null>(null);
  const requestCounterRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestCounterRef.current += 1;
      stopMediaStream(streamRef.current);
      streamRef.current = null;
    };
  }, []);

  const refreshDevices = useCallback(async (): Promise<MediaDeviceListResult> => {
    const list = await enumerateMediaDevices();
    if (mountedRef.current) {
      setDevices(list);
    }
    return list;
  }, []);

  useEffect(() => {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.addEventListener !== 'function'
    ) {
      return;
    }
    const handleDeviceChange = () => {
      void refreshDevices();
    };
    navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
    return () => {
      navigator.mediaDevices?.removeEventListener('devicechange', handleDeviceChange);
    };
  }, [refreshDevices]);

  const stopAll = useCallback(() => {
    requestCounterRef.current += 1;
    stopMediaStream(streamRef.current);
    streamRef.current = null;
    audioEnabledRef.current = false;
    videoEnabledRef.current = false;
    if (mountedRef.current) {
      setStream(null);
      setAudioEnabled(false);
      setVideoEnabled(false);
      setIsInitializing(false);
    }
  }, []);

  const applyStreamResult = useCallback(
    (
      nextStream: MediaStream | null,
      nextAudio: boolean,
      nextVideo: boolean,
      error: string | null,
    ) => {
      if (streamRef.current && streamRef.current !== nextStream) {
        stopMediaStream(streamRef.current);
      }
      streamRef.current = nextStream;

      if (nextStream) {
        for (const track of nextStream.getAudioTracks()) {
          track.enabled = nextAudio;
        }
        for (const track of nextStream.getVideoTracks()) {
          track.enabled = nextVideo;
        }
        const activeAudioSettings = nextStream.getAudioTracks()[0]?.getSettings?.();
        const activeVideoSettings = nextStream.getVideoTracks()[0]?.getSettings?.();
        if (activeAudioSettings?.deviceId) {
          audioDeviceIdRef.current = activeAudioSettings.deviceId;
          if (mountedRef.current) {
            setAudioDeviceId(activeAudioSettings.deviceId);
          }
        }
        if (activeVideoSettings?.deviceId) {
          videoDeviceIdRef.current = activeVideoSettings.deviceId;
          if (mountedRef.current) {
            setVideoDeviceId(activeVideoSettings.deviceId);
          }
        }
      }

      audioEnabledRef.current = nextAudio;
      videoEnabledRef.current = nextVideo;

      if (mountedRef.current) {
        setStream(nextStream);
        setAudioEnabled(nextAudio);
        setVideoEnabled(nextVideo);
        setMediaError(error);
      }
    },
    [],
  );

  const initMedia = useCallback(
    async (options: AcquireMediaOptions = {}): Promise<AcquireMediaResult> => {
      const requestId = ++requestCounterRef.current;
      if (mountedRef.current) {
        setIsInitializing(true);
        setMediaError(null);
      }

      const wantAudio = options.audio ?? true;
      const wantVideo = options.video ?? true;

      const promise = (async (): Promise<AcquireMediaResult> => {
        const result = await acquireLocalMedia({
          audio: wantAudio,
          video: wantVideo,
          audioDeviceId: options.audioDeviceId ?? (audioDeviceIdRef.current || undefined),
          videoDeviceId: options.videoDeviceId ?? (videoDeviceIdRef.current || undefined),
        });

        if (requestId !== requestCounterRef.current) {
          stopMediaStream(result.stream);
          return {
            stream: streamRef.current,
            audioEnabled: audioEnabledRef.current,
            videoEnabled: videoEnabledRef.current,
            error: null,
          };
        }

        const resolvedAudio = wantAudio && result.audioEnabled;
        const resolvedVideo = wantVideo && result.videoEnabled;
        applyStreamResult(result.stream, resolvedAudio, resolvedVideo, result.error);
        void refreshDevices();

        if (mountedRef.current) {
          setIsInitializing(false);
        }

        return {
          stream: result.stream,
          audioEnabled: resolvedAudio,
          videoEnabled: resolvedVideo,
          error: result.error,
        };
      })();

      initPromiseRef.current = promise;
      try {
        return await promise;
      } finally {
        if (initPromiseRef.current === promise) {
          initPromiseRef.current = null;
        }
      }
    },
    [applyStreamResult, refreshDevices],
  );

  const waitForSettled = useCallback(async () => {
    if (initPromiseRef.current) {
      const res = await initPromiseRef.current;
      return {
        stream: res.stream,
        audioEnabled: res.audioEnabled,
        videoEnabled: res.videoEnabled,
      };
    }
    return {
      stream: streamRef.current,
      audioEnabled: audioEnabledRef.current,
      videoEnabled: videoEnabledRef.current,
    };
  }, []);

  const setAudioEnabledDirect = useCallback((enabled: boolean) => {
    audioEnabledRef.current = enabled;
    if (streamRef.current) {
      for (const track of streamRef.current.getAudioTracks()) {
        track.enabled = enabled;
      }
    }
    if (mountedRef.current) {
      setAudioEnabled(enabled);
    }
  }, []);

  const setVideoEnabledDirect = useCallback((enabled: boolean) => {
    videoEnabledRef.current = enabled;
    if (streamRef.current) {
      for (const track of streamRef.current.getVideoTracks()) {
        track.enabled = enabled;
      }
    }
    if (mountedRef.current) {
      setVideoEnabled(enabled);
    }
  }, []);

  const toggleAudio = useCallback(
    async (next?: boolean): Promise<boolean> => {
      const target = next ?? !audioEnabledRef.current;
      const currentStream = streamRef.current;
      const hasAudioTrack = Boolean(
        currentStream && currentStream.getAudioTracks().some((t) => t.readyState === 'live'),
      );

      if (target && !hasAudioTrack) {
        const res = await initMedia({
          audio: true,
          video: videoEnabledRef.current,
          audioDeviceId: audioDeviceIdRef.current || undefined,
          videoDeviceId: videoDeviceIdRef.current || undefined,
        });
        return res.audioEnabled;
      }

      setAudioEnabledDirect(target);
      return target;
    },
    [initMedia, setAudioEnabledDirect],
  );

  const toggleVideo = useCallback(
    async (next?: boolean): Promise<boolean> => {
      const target = next ?? !videoEnabledRef.current;
      const currentStream = streamRef.current;
      const hasVideoTrack = Boolean(
        currentStream && currentStream.getVideoTracks().some((t) => t.readyState === 'live'),
      );

      if (target && !hasVideoTrack) {
        const res = await initMedia({
          audio: audioEnabledRef.current,
          video: true,
          audioDeviceId: audioDeviceIdRef.current || undefined,
          videoDeviceId: videoDeviceIdRef.current || undefined,
        });
        return res.videoEnabled;
      }

      setVideoEnabledDirect(target);
      return target;
    },
    [initMedia, setVideoEnabledDirect],
  );

  const selectAudioDevice = useCallback(
    async (deviceId: string): Promise<MediaStream | null> => {
      audioDeviceIdRef.current = deviceId;
      if (mountedRef.current) {
        setAudioDeviceId(deviceId);
      }
      const res = await initMedia({
        audio: true,
        video: videoEnabledRef.current,
        audioDeviceId: deviceId || undefined,
        videoDeviceId: videoDeviceIdRef.current || undefined,
      });
      return res.stream;
    },
    [initMedia],
  );

  const selectVideoDevice = useCallback(
    async (deviceId: string): Promise<MediaStream | null> => {
      videoDeviceIdRef.current = deviceId;
      if (mountedRef.current) {
        setVideoDeviceId(deviceId);
      }
      const res = await initMedia({
        audio: audioEnabledRef.current,
        video: true,
        audioDeviceId: audioDeviceIdRef.current || undefined,
        videoDeviceId: deviceId || undefined,
      });
      return res.stream;
    },
    [initMedia],
  );

  const getStream = useCallback(() => streamRef.current, []);

  return useMemo(
    () => ({
      stream,
      audioEnabled,
      videoEnabled,
      audioDeviceId,
      videoDeviceId,
      devices,
      isInitializing,
      mediaError,
      initMedia,
      waitForSettled,
      toggleAudio,
      toggleVideo,
      setAudioEnabledDirect,
      setVideoEnabledDirect,
      selectAudioDevice,
      selectVideoDevice,
      refreshDevices,
      getStream,
      stopAll,
    }),
    [
      stream,
      audioEnabled,
      videoEnabled,
      audioDeviceId,
      videoDeviceId,
      devices,
      isInitializing,
      mediaError,
      initMedia,
      waitForSettled,
      toggleAudio,
      toggleVideo,
      setAudioEnabledDirect,
      setVideoEnabledDirect,
      selectAudioDevice,
      selectVideoDevice,
      refreshDevices,
      getStream,
      stopAll,
    ],
  );
}
