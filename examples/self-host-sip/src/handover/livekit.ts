/**
 * The lines of `transfers.ts` on a LiveKit server you run.
 *
 * Moving a participant from one room to another (`MoveParticipant`) exists on LiveKit Cloud only.
 * Here the person stays in their line's room for the whole call, and this process carries the
 * audio and the keypad tones between that room and the consultation, then the caller's room.
 */
import {
  AudioSource,
  AudioStream,
  LocalAudioTrack,
  ParticipantKind,
  type RemoteParticipant,
  type RemoteTrack,
  type RemoteTrackPublication,
  Room,
  RoomEvent,
  TrackKind,
  TrackPublishOptions,
  TrackSource,
} from "@livekit/rtc-node";
import { AccessToken, RoomServiceClient, SipCallError, SipClient } from "livekit-server-sdk";
import { OUTBOUND_TRUNK_NAME } from "../sip/outbound-trunk";
import type { DialOutcome, Line, Telephony } from "./transfers";

const SAMPLE_RATE = 48_000;
/** Audio waiting to be sent beyond this is dropped: a late word is worse than a lost one. */
const MAX_DELAY_MS = 150;
const MAX_CALL_SECONDS = 4 * 60 * 60;
/** The agent takes a participant with this prefix in the call's room for the person who answered. */
const PERSON_PREFIX = "sip_transfer-";
const LINE_PREFIX = "handover-";
/** This process's own participant in a line's room. It is there for as long as the process runs. */
const ownerOf = (transferId: string) => `handover-${transferId}`;
const consultRoom = (transferId: string) => `consult-${transferId}`;
/** How long a line's room outlives the person in it, so a sweep still finds the caller of a dead handover. */
const LINE_DEPARTURE_SECONDS = 10 * 60;

export interface LiveKitTelephonyOptions {
  /** The server's WebSocket URL, for this process and for the agent's consultation ticket. */
  url: string;
  /** The same server over HTTP(S). */
  apiUrl: string;
  apiKey: string;
  apiSecret: string;
  log: (message: string) => void;
}

const isAgent = (participant: RemoteParticipant) => participant.kind === ParticipantKind.AGENT;
const isCaller = (participant: RemoteParticipant) =>
  !isAgent(participant) &&
  participant.kind !== ParticipantKind.EGRESS &&
  participant.kind !== ParticipantKind.INGRESS &&
  !participant.identity.startsWith(PERSON_PREFIX);

/** One room this process is in, and whose audio it takes from there. */
interface Leg {
  room: Room;
  hears: (participant: RemoteParticipant) => boolean;
  /** Stops for the audio carried out of this room, by track. */
  outgoing: Map<string, () => Promise<void>>;
}

/** Play one participant's audio into another room until it is stopped or ends. */
async function carry(track: RemoteTrack, to: Room): Promise<() => Promise<void>> {
  const source = new AudioSource(SAMPLE_RATE, 1, 1_000);
  const local = LocalAudioTrack.createAudioTrack("handover", source);
  const publication = await to.localParticipant!.publishTrack(local, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));
  const reader = new AudioStream(track, { sampleRate: SAMPLE_RATE, numChannels: 1, frameSizeMs: 20 }).getReader();
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (source.queuedDuration <= MAX_DELAY_MS) await source.captureFrame(value);
    }
  })().catch(() => undefined);
  return async () => {
    await reader.cancel().catch(() => undefined);
    await pump;
    if (to.isConnected && publication.sid) await to.localParticipant!.unpublishTrack(publication.sid).catch(() => undefined);
    await local.close(true).catch(() => undefined);
  };
}

/** Carry audio and keypad tones from one room to another, now and as people join. */
function carryAll(from: Leg, to: Leg, log: (message: string) => void): void {
  const start = (track: RemoteTrack, participant: RemoteParticipant) => {
    const sid = track.sid;
    if (!sid || track.kind !== TrackKind.KIND_AUDIO || !from.hears(participant)) return;
    const key = `${sid} ${to.room.name}`;
    if (from.outgoing.has(key)) return;
    const carried = carry(track, to.room);
    carried.catch((error: unknown) => log(`could not carry audio: ${error instanceof Error ? error.message : String(error)}`));
    from.outgoing.set(key, async () => (await carried.catch(() => undefined))?.());
  };
  from.room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, _publication: RemoteTrackPublication, participant: RemoteParticipant) => start(track, participant));
  from.room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
    const key = `${track.sid} ${to.room.name}`;
    void from.outgoing.get(key)?.();
    from.outgoing.delete(key);
  });
  from.room.on(RoomEvent.DtmfReceived, (code: number, digit: string, participant: RemoteParticipant) => {
    if (from.hears(participant) && to.room.isConnected) void to.room.localParticipant!.publishDtmf(code, digit).catch(() => undefined);
  });
  for (const participant of from.room.remoteParticipants.values()) {
    for (const publication of participant.trackPublications.values()) if (publication.track) start(publication.track, participant);
  }
}

/** How a dial that nobody answered ended. */
export function dialOutcome(error: unknown): DialOutcome {
  const status = error instanceof SipCallError ? error.sipStatusCode : undefined;
  if (status === 486 || status === 600 || status === 603) return "busy";
  if (status === 408 || status === 480 || status === 487) return "no_answer";
  const code = (error as { code?: unknown } | undefined)?.code;
  const name = (error as { name?: unknown } | undefined)?.name;
  // The SIP service ended the ringing after `ringingTimeout`. It says so in words only, with no SIP status.
  const rangOut = error instanceof Error && error.message.includes("sip request timed out");
  return rangOut || code === "deadline_exceeded" || name === "TimeoutError" ? "no_answer" : "failed";
}

/** Hangs up lines from the server's side, also those of a process that is gone. */
export function createLineCleanup(rooms: Pick<RoomServiceClient, "listRooms" | "listParticipants" | "removeParticipant" | "deleteRoom">, log: (message: string) => void) {
  const remove = (room: string) => rooms.deleteRoom(room).catch(() => undefined);
  /** Line rooms the last sweep found without their owner. */
  let ownerless = new Set<string>();

  async function endCallWithoutAgent(callRoom: string): Promise<void> {
    try {
      const present = await rooms.listParticipants(callRoom);
      // The server's participant kinds are numbers of the same enum.
      if (present.length > 0 && !present.some((participant) => Number(participant.kind) === ParticipantKind.AGENT)) await remove(callRoom);
    } catch {
      // The room is gone already.
    }
  }

  /** What a line's room is for, or nothing when the room is not a line. */
  function lineOf(room: { name: string; metadata: string }): { transferId: string; callRoom: string } | undefined {
    if (!room.name.startsWith(LINE_PREFIX)) return undefined;
    try {
      const { transferId, callRoom } = JSON.parse(room.metadata) as { transferId?: unknown; callRoom?: unknown };
      return typeof transferId === "string" && typeof callRoom === "string" ? { transferId, callRoom } : undefined;
    } catch {
      return undefined;
    }
  }

  async function hangUp(lineRoom: string, { transferId, callRoom }: { transferId: string; callRoom: string }): Promise<void> {
    await remove(consultRoom(transferId));
    await rooms.removeParticipant(callRoom, `${PERSON_PREFIX}${transferId}`).catch(() => undefined);
    await endCallWithoutAgent(callRoom);
    // Last: the next sweep finds the line again if this process dies on the way.
    await remove(lineRoom);
  }

  return {
    remove,
    endCallWithoutAgent,

    /** Hang up these lines now. */
    async hangUp(lineRooms: string[]): Promise<void> {
      // An empty list would ask for every room.
      if (lineRooms.length === 0) return;
      for (const room of await rooms.listRooms(lineRooms)) {
        const line = lineOf(room);
        if (line) await hangUp(room.name, line);
      }
    },

    /**
     * Hang up the lines whose handover is gone, whatever host it ran on. A line counts as left
     * behind when two sweeps in a row find its owner missing, so one that is just being opened,
     * or reconnecting, stays.
     */
    async sweep(): Promise<void> {
      const missing = new Set<string>();
      for (const room of await rooms.listRooms()) {
        const line = lineOf(room);
        if (!line) continue;
        const present = await rooms.listParticipants(room.name).catch(() => undefined);
        if (!present || present.some((participant) => participant.identity === ownerOf(line.transferId))) continue;
        if (!ownerless.has(room.name)) {
          missing.add(room.name);
          continue;
        }
        log(`hanging up a line left by an earlier run: ${room.name}`);
        await hangUp(room.name, line);
      }
      ownerless = missing;
    },
  };
}

export function createLiveKitTelephony(options: LiveKitTelephonyOptions) {
  const { url, apiUrl, apiKey, apiSecret, log } = options;
  const rooms = new RoomServiceClient(apiUrl, apiKey, apiSecret);
  const sip = new SipClient(apiUrl, apiKey, apiSecret);
  const cleanup = createLineCleanup(rooms, log);
  const { remove, endCallWithoutAgent } = cleanup;
  /** The line rooms this process has open. */
  const open = new Set<string>();

  async function token(room: string, identity: string, kind?: "agent"): Promise<string> {
    const access = new AccessToken(apiKey, apiSecret, { identity, ttl: "10m" });
    if (kind) access.kind = kind;
    access.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true, canUpdateOwnMetadata: true });
    return access.toJwt();
  }

  async function join(roomName: string, identity: string, hears: Leg["hears"], kind?: "agent"): Promise<Leg> {
    const room = new Room();
    const take = (publication: RemoteTrackPublication, participant: RemoteParticipant) => {
      if (publication.kind === TrackKind.KIND_AUDIO && hears(participant)) publication.setSubscribed(true);
    };
    room.on(RoomEvent.TrackPublished, take);
    await room.connect(url, await token(roomName, identity, kind), { autoSubscribe: false, dynacast: false });
    for (const participant of room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) take(publication as RemoteTrackPublication, participant);
    }
    return { room, hears, outgoing: new Map() };
  }

  async function leave(leg: Leg | undefined): Promise<void> {
    if (!leg) return;
    await Promise.all([...leg.outgoing.values()].map((stop) => stop()));
    leg.outgoing.clear();
    await leg.room.disconnect().catch(() => undefined);
  }

  const telephony: Telephony & { sweep(): Promise<void>; hangUp(): Promise<void> } = {
    async openLine({ transferId, callRoom, consult }) {
      const lineRoom = `${LINE_PREFIX}${transferId}`;
      const target = `line-${transferId}`;
      let personLeft!: () => void;
      let callerLeft!: () => void;
      const personGone = new Promise<void>((resolve) => (personLeft = resolve));
      const callerGone = new Promise<void>((resolve) => (callerLeft = resolve));
      let line: Leg | undefined;
      let consultation: Leg | undefined;
      let call: Leg | undefined;
      let closing: Promise<void> | undefined;

      const closeAll = async () => {
        // The caller's room first, so the agent knows at once that the person is gone.
        await leave(call);
        await leave(consultation);
        // Deleting the room is what hangs up, also a number that is still ringing.
        await remove(lineRoom);
        open.delete(lineRoom);
        await leave(line);
        if (consult) await remove(consultRoom(transferId));
      };
      const close = () => (closing ??= closeAll().catch((error: unknown) => log(`could not close a line: ${error instanceof Error ? error.message : String(error)}`)));

      const connectTo = async (roomName: string, identity: string, hears: Leg["hears"]): Promise<Leg> => {
        const leg = await join(roomName, identity, hears);
        // Closed while it was joining: do not stay behind.
        if (closing) {
          await leave(leg);
          throw new Error("the line was closed");
        }
        return leg;
      };

      try {
        open.add(lineRoom);
        await rooms.createRoom({ name: lineRoom, emptyTimeout: 60, departureTimeout: LINE_DEPARTURE_SECONDS, metadata: JSON.stringify({ transferId, callRoom }) });
        if (consult) await rooms.createRoom({ name: consultRoom(transferId), emptyTimeout: 120, departureTimeout: 5 });
        line = await join(lineRoom, ownerOf(transferId), (participant) => participant.identity === target, "agent");
      } catch (error) {
        await close();
        throw error;
      }
      const lineLeg = line;
      lineLeg.room.on(RoomEvent.Disconnected, () => personLeft());

      return {
        consult: consult ? { url, token: await token(consultRoom(transferId), `agent-${transferId}`, "agent") } : undefined,
        line: {
          personLeft: personGone,
          callerLeft: callerGone,
          close,

          async dial(number, ringTimeoutSeconds) {
            try {
              const trunk = (await sip.listSipOutboundTrunk()).find((candidate) => candidate.name === OUTBOUND_TRUNK_NAME);
              if (!trunk) {
                log(`there is no outbound trunk "${OUTBOUND_TRUNK_NAME}": run npm run sip:setup`);
                return "failed";
              }
              await sip.createSipParticipant(trunk.sipTrunkId, number, lineRoom, {
                participantIdentity: target,
                participantName: "Transfer",
                hidePhoneNumber: true,
                waitUntilAnswered: true,
                ringingTimeout: ringTimeoutSeconds,
                maxCallDuration: MAX_CALL_SECONDS,
                timeout: ringTimeoutSeconds + 15,
              });
            } catch (error) {
              const outcome = dialOutcome(error);
              if (outcome === "failed" && !closing) log(`the dial failed: ${error instanceof Error ? error.message : String(error)}`);
              return outcome;
            }
            lineLeg.room.on(RoomEvent.ParticipantDisconnected, (participant: RemoteParticipant) => {
              if (participant.identity === target) personLeft();
            });
            // They may have hung up before the line above.
            const present = await rooms.listParticipants(lineRoom).catch(() => []);
            if (!present.some((participant) => participant.identity === target)) personLeft();
            return "answered";
          },

          async joinConsult() {
            consultation = await connectTo(consultRoom(transferId), `sip_consult-${transferId}`, isAgent);
            carryAll(consultation, lineLeg, log);
            carryAll(lineLeg, consultation, log);
          },

          async joinCall() {
            const leg = await connectTo(callRoom, `${PERSON_PREFIX}${transferId}`, isCaller);
            call = leg;
            const callers = () => [...leg.room.remoteParticipants.values()].filter(isCaller);
            if (callers().length === 0) return false;
            leg.room.on(RoomEvent.ParticipantDisconnected, () => {
              if (callers().length === 0) callerLeft();
            });
            leg.room.on(RoomEvent.Disconnected, () => callerLeft());
            carryAll(leg, lineLeg, log);
            carryAll(lineLeg, leg, log);
            const consulted = consultation;
            consultation = undefined;
            await leave(consulted);
            return true;
          },
        } satisfies Line,
      };
    },

    endCallWithoutAgent,

    sweep: cleanup.sweep,

    /** Hang up every line this process has open. */
    hangUp: () => cleanup.hangUp([...open]),
  };
  return telephony;
}
