// ChatIt web guest client — join a public meeting from a browser link.
// No account, no app install. Anonymous Firebase Auth + Firestore signalling
// + plain browser WebRTC, compatible with the Android app.
//
// Protocol (mirrors the Android code, do not change one side without the other):
//   Conference doc:  conferences/{roomId}  where roomId = room code with "-" -> "_"
//                    (e.g. code CHAT-123456 -> doc CHAT_123456)
//     fields read:   roomCode, title, hostUid, hostEmail, callMode, status,
//                    memberUids, invitedEmails, isPublic
//     join:          guest must be signed in (anonymous counts) and the room
//                    must be ACTIVE and isPublic == true; joining adds only
//                    your own uid to memberUids (plus updatedAt).
//   Signal docs:     conferences/{roomId}/signals/{signalId}
//     fields:        roomId, fromUid, toUid, signalType, sdpOrCandidate, createdAt
//     signalType:    "OFFER" | "ANSWER" | "ICE" | "BYE"
//     signalId:      "sig_" + 20 random chars
//     ICE encoding:  sdpMid + "|||" + sdpMLineIndex + "|||" + candidate SDP
//                    (exactly as WebRtcCallEngine encodes it)
//     SDP payload:   the full SDP string, truncated to 19500 chars.
//   Initiator rule (prevents SDP glare): the peer with the smaller uid
//     (string comparison, myUid < peerUid) creates the offer.
//   Guests get media only: no room key, so no encrypted notes/whiteboard/chat.

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import { getAuth, signInAnonymously } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import {
  getFirestore, doc, getDoc, updateDoc, setDoc, deleteDoc,
  collection, query, where, onSnapshot, serverTimestamp,
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig, FIRESTORE_DATABASE_ID } from "./firebase-config.js";

// ICE servers copied from the Android app (WebRtcCallEngine) so a browser
// guest gets the same relay path as a phone: Google + Cloudflare STUN, the
// app's own TURN relay, then the public fallbacks. Without a TURN relay,
// two guests behind carrier-grade NAT usually cannot connect at all.
const ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun1.l.google.com:19302" },
  { urls: "stun:stun2.l.google.com:19302" },
  { urls: "stun:stun3.l.google.com:19302" },
  { urls: "stun:stun4.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.relay.metered.ca:80" },
  { urls: "turn:global.relay.metered.ca:80", username: "b29de45d7cd3425b62b521ab", credential: "i9f7dKymoeCZeeHy" },
  { urls: "turn:global.relay.metered.ca:80?transport=tcp", username: "b29de45d7cd3425b62b521ab", credential: "i9f7dKymoeCZeeHy" },
  { urls: "turn:global.relay.metered.ca:443", username: "b29de45d7cd3425b62b521ab", credential: "i9f7dKymoeCZeeHy" },
  { urls: "turns:global.relay.metered.ca:443?transport=tcp", username: "b29de45d7cd3425b62b521ab", credential: "i9f7dKymoeCZeeHy" },
  { urls: "stun:openrelay.metered.ca:80" },
  { urls: "turn:openrelay.metered.ca:80", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turn:openrelay.metered.ca:443?transport=tcp", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "turns:openrelay.metered.ca:443?transport=tcp", username: "openrelayproject", credential: "openrelayproject" },
  { urls: "stun:freestun.net:3478" },
  { urls: "turn:freeturn.net:3478", username: "free", credential: "free" },
  { urls: "turn:freeturn.net:3478?transport=tcp", username: "free", credential: "free" },
  { urls: "turns:freeturn.net:5349", username: "free", credential: "free" },
];

const MAX_ICE_RESTARTS = 2;

const $ = (id) => document.getElementById(id);
const joinCard = $("joinCard"), callView = $("callView");
const codeInput = $("codeInput"), nameInput = $("nameInput"), joinBtn = $("joinBtn");
const joinError = $("joinError"), callError = $("callError");
const roomTitleEl = $("roomTitle"), roomCodeEl = $("roomCode"), callStatusEl = $("callStatus");
const meetingNameEl = $("meetingName"), meetingTitleEl = $("meetingTitle");
const previewVideo = $("previewVideo"), previewBtn = $("previewBtn"), previewStatus = $("previewStatus");
const remoteGrid = $("remoteGrid"), localVideo = $("localVideo"), selfLabel = $("selfLabel");
const muteBtn = $("muteBtn"), camBtn = $("camBtn"), leaveBtn = $("leaveBtn"), peerNote = $("peerNote");

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app, FIRESTORE_DATABASE_ID);

let myUid = null;
let myName = "Guest";
let roomId = null;
let roomCode = null;
let localStream = null;
let previewReady = false;
let micOn = true;
let camOn = true;
let joined = false;

// peerUid -> { pc, offered, remoteDescSet:Set, pending:[], tile, stream, videoEl, hasVideo }
const peers = new Map();
// ICE restarts per peer, kept apart from the peer entry: closePeer deletes
// the entry, so a counter stored on it would reset and restarts could loop
// forever. (Android keeps the same separate iceRestarts map.)
const iceRestarts = new Map();
const processedSignalIds = new Set();
let unsubRoom = null;
let unsubSignals = null;

function showError(el, msg) {
  el.textContent = msg;
  el.hidden = !msg;
}
function setStatus(text) { callStatusEl.textContent = text; }

// Same normalisation as Android joinConferenceByIdOrCode: full code
// ("CHAT-123456"), bare digits ("123456"), doc id ("CHAT_123456") or an
// older 4-digit code. The document id is always CHAT_<digits>.
function normalizeCode(raw) {
  const cleaned = raw.trim().toUpperCase().replace(/ /g, "").replace(/-/g, "_");
  if (/^\d{4,6}$/.test(cleaned)) return "CHAT_" + cleaned;
  return cleaned;
}

function randomSignalId() {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = new Uint8Array(20);
  crypto.getRandomValues(bytes);
  return "sig_" + Array.from(bytes, (b) => chars[b % chars.length]).join("");
}

async function sendSignal(toUid, signalType, sdpOrCandidate) {
  if (!roomId || !myUid || !toUid || !sdpOrCandidate) return;
  await setDoc(doc(db, "conferences", roomId, "signals", randomSignalId()), {
    roomId,
    fromUid: myUid,
    toUid,
    signalType,
    sdpOrCandidate: sdpOrCandidate.slice(0, 19500),
    createdAt: serverTimestamp(),
  });
}

function peerTile(peerUid) {
  let entry = peers.get(peerUid);
  if (entry && entry.tile) return entry;
  const tile = document.createElement("div");
  tile.className = "tile audio-only";
  tile.innerHTML = '<span class="tag"></span><span class="waiting">Waiting for video…</span>';
  tile.querySelector(".tag").textContent = "Participant " + peerUid.slice(-4);
  const video = document.createElement("video");
  video.autoplay = true;
  video.playsInline = true;
  tile.prepend(video);
  remoteGrid.appendChild(tile);
  const stream = new MediaStream();
  video.srcObject = stream;
  if (entry) {
    entry.tile = tile;
    entry.videoEl = video;
    entry.stream = stream;
  } else {
    peers.set(peerUid, { tile, videoEl: video, stream, offered: false, remoteDescSet: new Set(), pending: [] });
  }
  return peers.get(peerUid);
}

function removePeerTile(peerUid) {
  const entry = peers.get(peerUid);
  if (entry && entry.tile) entry.tile.remove();
}

function getOrCreatePeerConnection(peerUid) {
  let entry = peers.get(peerUid);
  if (entry && entry.pc) return entry.pc;
  peerTile(peerUid);
  entry = peers.get(peerUid);

  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
  entry.pc = pc;

  if (localStream) {
    for (const track of localStream.getTracks()) pc.addTrack(track, localStream);
  }

  pc.onicecandidate = (e) => {
    if (!e.candidate) return;
    const encoded = e.candidate.sdpMid + "|||" + e.candidate.sdpMLineIndex + "|||" + e.candidate.candidate;
    sendSignal(peerUid, "ICE", encoded).catch(() => {});
  };

  pc.ontrack = (e) => {
    const track = e.track;
    entry.stream.addTrack(track);
    if (track.kind === "video") {
      entry.hasVideo = true;
      entry.tile.classList.remove("audio-only");
      const w = entry.tile.querySelector(".waiting");
      if (w) w.remove();
    }
    updatePeerNote();
  };

  pc.oniceconnectionstatechange = () => {
    const state = pc.iceConnectionState;
    if (state === "connected" || state === "completed") setStatus("Connected");
    else if (state === "checking") setStatus("Connecting…");
    else if (state === "disconnected") setStatus("Reconnecting…");
    else if (state === "failed") {
      setStatus("Connection failed — retrying…");
      restartPeer(peerUid);
    }
  };

  return pc;
}

function closePeer(peerUid) {
  const entry = peers.get(peerUid);
  if (!entry) return;
  try { entry.pc && entry.pc.close(); } catch (_) {}
  removePeerTile(peerUid);
  peers.delete(peerUid);
  updatePeerNote();
}

async function restartPeer(peerUid) {
  const entry = peers.get(peerUid);
  if (!entry) return;
  const attempts = (iceRestarts.get(peerUid) || 0) + 1;
  if (attempts > MAX_ICE_RESTARTS) { setStatus("Connection failed"); return; }
  iceRestarts.set(peerUid, attempts);
  await new Promise((r) => setTimeout(r, 1500));
  if (!joined || !peers.has(peerUid)) return;
  closePeer(peerUid);
  const pc = getOrCreatePeerConnection(peerUid);
  if (myUid < peerUid) {
    peers.get(peerUid).offered = true;
    await createAndSendOffer(peerUid, pc);
  }
}

async function createAndSendOffer(peerUid, pc) {
  const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
  await pc.setLocalDescription(offer);
  await sendSignal(peerUid, "OFFER", offer.sdp);
}

async function createAndSendAnswer(peerUid, pc) {
  const answer = await pc.createAnswer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
  await pc.setLocalDescription(answer);
  await sendSignal(peerUid, "ANSWER", answer.sdp);
}

function flushPendingIce(peerUid, pc) {
  const entry = peers.get(peerUid);
  if (!entry) return;
  const queued = entry.pending.splice(0);
  for (const c of queued) pc.addIceCandidate(c).catch(() => {});
}

// Split "sdpMid|||sdpMLineIndex|||candidate" the same way Android does
// (split on "|||" with limit 3 — the candidate SDP itself is the remainder).
function parseIce(encoded) {
  const i1 = encoded.indexOf("|||");
  const i2 = i1 < 0 ? -1 : encoded.indexOf("|||", i1 + 3);
  if (i1 < 0 || i2 < 0) return null;
  const mLineIndex = parseInt(encoded.slice(i1 + 3, i2), 10);
  if (Number.isNaN(mLineIndex)) return null;
  return { sdpMid: encoded.slice(0, i1), sdpMLineIndex: mLineIndex, candidate: encoded.slice(i2 + 3) };
}

async function handleSignal(signal) {
  const peerUid = signal.fromUid;
  if (!peerUid || peerUid === myUid) return;
  try {
    if (signal.signalType === "OFFER") {
      const pc = getOrCreatePeerConnection(peerUid);
      await pc.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp: signal.sdpOrCandidate }));
      peers.get(peerUid).remoteDescSet.add(peerUid);
      flushPendingIce(peerUid, pc);
      await createAndSendAnswer(peerUid, pc);
    } else if (signal.signalType === "ANSWER") {
      const entry = peers.get(peerUid);
      if (!entry || !entry.pc) return;
      await entry.pc.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp: signal.sdpOrCandidate }));
      entry.remoteDescSet.add(peerUid);
      flushPendingIce(peerUid, entry.pc);
    } else if (signal.signalType === "ICE") {
      const parsed = parseIce(signal.sdpOrCandidate);
      if (!parsed) return;
      const candidate = new RTCIceCandidate({ candidate: parsed.candidate, sdpMid: parsed.sdpMid, sdpMLineIndex: parsed.sdpMLineIndex });
      const entry = peers.get(peerUid);
      if (entry && entry.pc && entry.remoteDescSet.has(peerUid)) {
        entry.pc.addIceCandidate(candidate).catch(() => {});
      } else {
        peerTile(peerUid);
        peers.get(peerUid).pending.push(candidate);
      }
    } else if (signal.signalType === "BYE") {
      closePeer(peerUid);
    }
  } catch (err) {
    console.warn("signal handling failed", signal.signalType, err);
  }
}

// Deterministic initiator rule, as in Android syncPeers: connect to every
// remote member; the side with the smaller uid makes the offer.
function syncPeers(memberUids) {
  const remote = memberUids.filter((u) => u && u !== myUid);
  for (const uid of [...peers.keys()]) {
    if (!remote.includes(uid)) closePeer(uid);
  }
  for (const peerUid of remote) {
    const pc = getOrCreatePeerConnection(peerUid);
    const entry = peers.get(peerUid);
    if (myUid < peerUid && !entry.offered) {
      entry.offered = true;
      createAndSendOffer(peerUid, pc).catch((e) => console.warn("offer failed", e));
    }
  }
  updatePeerNote();
}

function updatePeerNote() {
  const n = peers.size;
  peerNote.textContent = n === 0
    ? "You're the only one here so far — others join with the same code."
    : n + (n === 1 ? " other person" : " other people") + " in the meeting.";
}

async function ensureSignedIn() {
  if (!myUid) {
    const cred = await signInAnonymously(auth);
    myUid = cred.user.uid;
  }
}

// Before joining: show the meeting name for this code, so the guest
// knows what they are joining. Called when a link is opened and when
// the code in the box changes.
async function previewRoom(code) {
  const clean = (code || "").trim();
  if (!clean) { meetingNameEl.hidden = true; return; }
  try {
    await ensureSignedIn();
    const snap = await getDoc(doc(db, "conferences", normalizeCode(clean)));
    if (!snap.exists()) throw new Error("Room not found. Check the code and try again.");
    const room = snap.data();
    if (room.status !== "ACTIVE") throw new Error("This room has ended. Ask the host to start a new call.");
    if (room.isPublic !== true) throw new Error("This room is invite-only. Ask the host to make it public, or open it in the ChatIt app with an account.");
    meetingTitleEl.textContent = room.title || "ChatIt meeting";
    meetingNameEl.hidden = false;
    showError(joinError, "");
  } catch (err) {
    meetingNameEl.hidden = true;
    showError(joinError, err && err.message ? err.message : String(err));
  }
}

// Camera & mic first: the guest taps this, the browser asks for
// permission, and they see themselves before joining.
async function enablePreview() {
  previewBtn.disabled = true;
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 } },
      audio: true,
    });
    previewVideo.srcObject = localStream;
    previewVideo.hidden = false;
    previewReady = true;
    previewStatus.textContent = "Camera & mic are on — you can see yourself. Tap Join meeting when you're ready.";
    previewBtn.textContent = "Camera & mic on";
  } catch (e) {
    previewStatus.textContent = e && e.name === "NotAllowedError"
      ? "Camera or mic was blocked. Allow camera and mic for this site, then tap again."
      : "Couldn't start your camera or mic. Check the browser permissions and tap again.";
    previewBtn.disabled = false;
  }
}

async function joinMeeting() {
  showError(joinError, "");
  const code = codeInput.value.trim();
  if (!code) { showError(joinError, "Enter a meeting code, or open the link the host shared."); return; }
  joinBtn.disabled = true;
  joinBtn.textContent = "Joining…";
  try {
    const cred = await signInAnonymously(auth);
    myUid = cred.user.uid;
    myName = nameInput.value.trim() || "Guest";
    selfLabel.textContent = "You — " + myName;

    roomId = normalizeCode(code);
    const roomRef = doc(db, "conferences", roomId);
    const snap = await getDoc(roomRef);
    if (!snap.exists()) throw new Error("Room not found. Check the code and try again.");
    const room = snap.data();
    if (room.status !== "ACTIVE") throw new Error("This room has ended. Ask the host to start a new call.");
    if (room.isPublic !== true) throw new Error("This room is invite-only. Ask the host to make it public, or open it in the ChatIt app with an account.");
    roomCode = room.roomCode || code.toUpperCase();

    // Joining = adding only yourself to memberUids. Until you are a member
    // the other side never sees you as a peer, and the rules won't let you
    // send signals (signal create requires membership).
    const members = Array.isArray(room.memberUids) ? room.memberUids : [];
    if (!members.includes(myUid)) {
      await updateDoc(roomRef, {
        memberUids: [...new Set([...members, myUid])].slice(0, 25),
        updatedAt: serverTimestamp(),
      });
    }

    // Camera + mic: reuse the preview stream if the guest already
    // turned it on above, otherwise ask for permission now.
    if (!localStream) {
      try {
        localStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 640 }, height: { ideal: 480 } },
          audio: true,
        });
      } catch (e) {
        throw new Error(
          e && e.name === "NotAllowedError"
            ? "Camera or mic was blocked. Allow camera and mic for this site, then try again."
            : "Couldn't start your camera or mic (" + (e && e.name ? e.name : "unknown error") + "). Check the browser permissions and try again."
        );
      }
    }
    localVideo.srcObject = localStream;

    roomTitleEl.textContent = room.title || "ChatIt meeting";
    roomCodeEl.textContent = roomCode;
    joinCard.hidden = true;
    callView.hidden = false;
    setStatus("Connecting…");
    joined = true;

    // Watch the room: new members arrive, members leave, room ends.
    unsubRoom = onSnapshot(roomRef, (s) => {
      if (!s.exists()) { leaveMeeting("This room was deleted."); return; }
      const data = s.data();
      if (data.status === "ENDED") { leaveMeeting("This room has ended."); return; }
      syncPeers(Array.isArray(data.memberUids) ? data.memberUids : []);
    });

    // Incoming signals addressed to me. Each one is consumed (deleted)
    // after handling, as Android does.
    const sigQuery = query(
      collection(db, "conferences", roomId, "signals"),
      where("toUid", "==", myUid),
    );
    unsubSignals = onSnapshot(sigQuery, (snap2) => {
      for (const d of snap2.docs) {
        if (processedSignalIds.has(d.id)) continue;
        processedSignalIds.add(d.id);
        const signal = { id: d.id, ...d.data() };
        handleSignal(signal).finally(() => {
          deleteDoc(doc(db, "conferences", roomId, "signals", d.id)).catch(() => {});
        });
      }
    });

    syncPeers(members.includes(myUid) ? members : [...members, myUid]);
  } catch (err) {
    showError(joinError, err && err.message ? err.message : String(err));
    await cleanupAfterFailedJoin();
  } finally {
    joinBtn.disabled = false;
    joinBtn.textContent = "Join meeting";
  }
}

async function cleanupAfterFailedJoin() {
  // Keep the preview stream running so the guest can retry without
  // allowing camera/mic again; only stop a stream started inside join.
  if (localStream && !previewReady) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  joined = false;
}

async function leaveMeeting(message) {
  // Tell peers we're gone (BYE) and close everything. Leaving does not
  // remove you from memberUids — the rules only allow adding yourself,
  // never removing — so a rejoin with the same code just works.
  const peerUids = [...peers.keys()];
  for (const uid of peerUids) {
    await sendSignal(uid, "BYE", "bye").catch(() => {});
  }
  if (unsubRoom) { unsubRoom(); unsubRoom = null; }
  if (unsubSignals) { unsubSignals(); unsubSignals = null; }
  for (const uid of [...peers.keys()]) closePeer(uid);
  processedSignalIds.clear();
  iceRestarts.clear();
  if (localStream) { localStream.getTracks().forEach((t) => t.stop()); localStream = null; }
  previewReady = false;
  previewVideo.srcObject = null;
  previewVideo.hidden = true;
  previewBtn.disabled = false;
  previewBtn.textContent = "Turn on camera & mic";
  previewStatus.textContent = "Tap to allow camera and mic, so you can see yourself before joining.";
  joined = false;
  callView.hidden = true;
  joinCard.hidden = false;
  if (message) showError(joinError, message);
}

function setMic(on) {
  micOn = on;
  if (localStream) localStream.getAudioTracks().forEach((t) => { t.enabled = on; });
  muteBtn.textContent = on ? "Mute" : "Unmute";
}
function setCam(on) {
  camOn = on;
  if (localStream) localStream.getVideoTracks().forEach((t) => { t.enabled = on; });
  camBtn.textContent = on ? "Camera off" : "Camera on";
}

joinBtn.addEventListener("click", joinMeeting);
codeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") joinMeeting(); });
codeInput.addEventListener("change", () => { previewRoom(codeInput.value); });
previewBtn.addEventListener("click", enablePreview);
muteBtn.addEventListener("click", () => setMic(!micOn));
camBtn.addEventListener("click", () => setCam(!camOn));
leaveBtn.addEventListener("click", () => leaveMeeting(""));
window.addEventListener("beforeunload", () => {
  if (joined) {
    for (const uid of peers.keys()) sendSignal(uid, "BYE", "bye").catch(() => {});
  }
});

// Open with a code from the link — show the meeting name first, ask
// for the name and for camera/mic, then the guest taps Join. Accepted forms:
//   https://thatselim.github.io/chatit-guest/CHAT-123456  (path, as shared by the app)
//   ?code=CHAT-123456
//   ?room=CHAT-123456  (old links)
const urlParams = new URLSearchParams(location.search);
const pathCode = decodeURIComponent(location.pathname.replace(/^\/+|\/+$/g, "").split("/").pop() || "");
const urlCode = urlParams.get("code") || urlParams.get("room") ||
  (/^CHAT-\d{4,6}$/i.test(pathCode) ? pathCode : "");
if (urlCode) {
  codeInput.value = urlCode.trim();
  previewRoom(urlCode);
}
