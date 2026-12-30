/**
 * A LiveKit room as the call a voice session serves (`../call-room.ts`).
 */

import { AudioResampler, RoomEvent, type AudioFrame, type AudioSource, type Room } from "@livekit/rtc-node";
import type { VoiceCallRoom } from "../call-room.js";
import { isCaller } from "./call-opening.js";
import { publishTransferTrack } from "./transfer-audio.js";
import { isTransferTarget } from "./transfer-handoff.js";

/** WebRTC/Opus uses a 48 kHz clock. Kugel's native 24 kHz PCM remains the TTS contract;
 * agents-js performs the explicit, duration-preserving 2x resample before frames enter
 * rtc-node instead of leaving it implicit in the native publishing layer. */
const LIVEKIT_PLAYOUT_SAMPLE_RATE = 48000;

/**
 * The caller's audio is delivered at 16 kHz, the rate Silero VAD and every wired STT
 * (Azure, Deepgram, ElevenLabs) consume. At the SDK default of 24 kHz both VAD and STT
 * ran their own JavaScript resampler, one native round trip per 10 ms frame each: 12.6%
 * of a 4-call runner.s main thread in a load test. Asking the room's
 * audio stream for 16 kHz resamples once, natively, before JavaScript sees a frame.
 */
const LIVEKIT_INPUT_SAMPLE_RATE = 16000;

/** What this room reads of agents-js's private `ParticipantAudioOutput`. */
interface AgentAudioOutput {
  publication?: { sid?: string };
  startedFuture?: { done?: boolean; await: Promise<unknown> };
  /** What it captures the voice track's audio into. */
  audioSource?: Pick<AudioSource, "sampleRate" | "captureFrame" | "clearQueue" | "waitForPlayout">;
}

/**
 * `frames` on the agent's voice track, beside the session's segments (a waiting line): LiveKit
 * counts none of it, and the reply waits until it is over. A second track would be a second
 * microphone of the agent, and LiveKit would name it as the track its transcripts are of.
 * Nothing plays before the caller's side has subscribed to the track.
 */
function playOnVoiceTrack(output: AgentAudioOutput | undefined, frames: AudioFrame[]) {
  const source = output?.startedFuture?.done ? output.audioSource : undefined;
  if (!source || !frames[0]) return null;
  let stopped = false;
  const play = async () => {
    const resampler = new AudioResampler(frames[0]!.sampleRate, source.sampleRate, 1);
    for (const frame of [...frames.flatMap((each) => resampler.push(each)), ...resampler.flush()]) {
      if (stopped) return;
      await source.captureFrame(frame);
    }
    if (!stopped) await source.waitForPlayout();
  };
  return {
    done: play().finally(() => void (stopped = true)),
    cut: () => {
      if (stopped) return;
      stopped = true;
      source.clearQueue();
    },
  };
}

/** `room`, already connected as the agent participant, as a voice call. */
export function livekitCallRoom(room: Room, name: string): VoiceCallRoom {
  let started: { _roomIO?: unknown } | undefined;
  let closed = false;
  room.on(RoomEvent.Disconnected, () => void (closed = true));
  // LiveKit's room output for the agent's voice (agents-js keeps it private): the transfer
  // track this room also publishes is a microphone too, so the room's own list of tracks
  // cannot tell them apart.
  const output = () =>
    (started?._roomIO as { participantAudioOutput?: AgentAudioOutput } | undefined)?.participantAudioOutput;
  const agentAudioTrackSid = () => output()?.publication?.sid || undefined;
  return {
    agentAudioTrackSid,
    // The session starts publishing without waiting for it, and the output holds every frame
    // back until the track is published and subscribed (`startedFuture`): an early reply's
    // audio goes out from then on, so its track is named then.
    agentAudioTrackPublished: () => {
      const sid = agentAudioTrackSid();
      const audioStarted = output()?.startedFuture?.await;
      if (sid || closed || !audioStarted) return Promise.resolve(sid);
      return new Promise<string | undefined>((resolve) => {
        const onClosed = () => resolve(undefined);
        room.once(RoomEvent.Disconnected, onClosed);
        audioStarted
          .then(() => resolve(agentAudioTrackSid()), () => resolve(undefined))
          .finally(() => room.off(RoomEvent.Disconnected, onClosed));
      });
    },
    name,
    participants: () => room.remoteParticipants.values(),
    onParticipantConnected: (listener) => void room.on(RoomEvent.ParticipantConnected, listener),
    onParticipantDisconnected: (listener) => void room.on(RoomEvent.ParticipantDisconnected, listener),
    onDisconnected: (listener) => void room.on(RoomEvent.Disconnected, (reason) => listener(String(reason))),
    startSession: async ({ session, agent, onTypedText }) => {
      started = session;
      await session.start({
        agent,
        room,
        inputOptions: {
          audioSampleRate: LIVEKIT_INPUT_SAMPLE_RATE,
          /**
           * THE HOST DECIDES WHEN THE CALL IS OVER, not the caller's client leaving.
           *
           * By default LiveKit closes the session on a client-initiated disconnect, and the agent
           * stays in the room without one: a caller the platform lets back in during its grace
           * gets an agent that never answers. `caller-watchdog.ts` ends a call nobody came back to.
           */
          closeOnDisconnect: false,
          /**
           * A TYPED MESSAGE IS A CALLER TURN, and it was not being recorded as one.
           *
           * Speech reaches the conversation log through the STT plugin, which reports every
           * final result. Text arrives on a different path entirely — the SDK's chat topic —
           * and nothing on it reported anything, so a call conducted by typing produced a
           * transcript containing only the agent's half. `onTypedText` reports it and then
           * answers it the SDK's own way.
           */
          textInputCallback: (activeSession, event) => onTypedText(activeSession, event.text),
        },
        outputOptions: { audioSampleRate: LIVEKIT_PLAYOUT_SAMPLE_RATE },
      });
      // LiveKit relinks a caller who returns under the same identity, and ignores any other, so
      // a caller back under a new one is heard only from here. Added after the start so this
      // runs after LiveKit's own listener, which links a call's first caller.
      room.on(RoomEvent.ParticipantConnected, (participant) => {
        const io = session._roomIO;
        if (!io || io.isParticipantAvailable) return;
        if (isCaller(participant) && !isTransferTarget(participant)) io.setParticipant(participant.identity);
      });
    },
    playAside: (frames) => playOnVoiceTrack(output(), frames),
    publishTransferTrack: () => publishTransferTrack(room),
    disconnect: () => room.disconnect(),
  };
}
