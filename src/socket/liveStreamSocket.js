
const { LiveStream, User } = require('../models');

module.exports = (io) => {
  // Real number of people watching: distinct users in the room, not counting
  // the host or admin monitors. Repeated joins from one phone count once.
  const countViewers = (liveStreamId, streamerId) => {
    const room = io.sockets.adapter.rooms.get(`live-stream:${liveStreamId}`);
    if (!room) return 0;
    const ids = new Set();
    for (const socketId of room) {
      const s = io.sockets.sockets.get(socketId);
      const uid = s?.data?.userId;
      if (!uid) continue;
      if (streamerId && String(uid) === String(streamerId)) continue;
      if (s?.data?.user?.isAdminAccount === true) continue;
      ids.add(String(uid));
    }
    return ids.size;
  };
  const streamerOf = (liveStream) =>
    liveStream ? String(liveStream.streamer?._id || liveStream.streamer) : null;
  // Tell everyone in the live (host included) the exact count
  const broadcastViewerCount = (liveStreamId, streamerId) => {
    const viewerCount = countViewers(liveStreamId, streamerId);
    io.to(`live-stream:${liveStreamId}`).emit('live-stream:viewer-count', {
      liveStreamId: String(liveStreamId),
      viewerCount,
    });
    return viewerCount;
  };

  // Live stream socket handlers
  const joinLiveStreamRoom = async (socket, data) => {
    try {
      const { liveStreamId } = data;
      const userId = socket.data.userId;
      
      const alreadyInRoom = socket.rooms.has(`live-stream:${liveStreamId}`);
      socket.join(`live-stream:${liveStreamId}`);
      console.log(`User ${userId} joined live stream room ${liveStreamId}`);

      // Join the room
      
      // Update the live stream viewers
      const liveStream = await LiveStream.findById(liveStreamId);
      
      if (!liveStream) {
        socket.emit('error', { message: 'Live stream not found' });
        return;
      }
      
      const streamerId = streamerOf(liveStream);
      const isStreamer = streamerId === String(userId);
      // Admins watch for free: the server flags their record isAdminViewer (never billed),
      // countViewers skips them, and the room is not told they joined.
      const isAdminWatcher = socket.data.user?.isAdminAccount === true;
      // Record the viewer (the host is never a viewer). Done as single atomic
      // updates: a phone often sends 'join' several times at once, and the old
      // read-push-save created one viewer record per join — and billing runs
      // per record, so the same person could be charged several times.
      // Normally POST /live-streams/:id/join has already created the record.
      if (!isStreamer) {
        const added = await LiveStream.updateOne(
          { _id: liveStream._id, 'viewers.user': { $ne: userId } },
          { $push: { viewers: { user: userId, joinedAt: new Date() } } }
        );
        if (!added.modifiedCount) {
          // Already a viewer (e.g. coming back) — just mark as watching again
          await LiveStream.updateOne(
            { _id: liveStream._id, 'viewers.user': userId },
            { $set: { 'viewers.$.leftAt': null } }
          );
        }
      }
      const freshStream = (await LiveStream.findById(liveStream._id)) || liveStream;
      
      const viewerCount = broadcastViewerCount(liveStreamId, streamerId);
      // Notify the room once per real new viewer (not on repeat joins, not the host)
      if (!isStreamer && !isAdminWatcher && !alreadyInRoom) {
        socket.to(`live-stream:${liveStreamId}`).emit('live-stream:viewer-joined', {
          userId,
          user: socket.data.user,
          viewerCount,
        });
      }
      socket.emit('live-stream:joined', {
        liveStreamId,
        liveStream: freshStream,
        viewerCount,
      });

    } catch (error) {
      console.error('Error in joinLiveStreamRoom:', error);
      socket.emit('error', { message: 'Failed to join live stream' });
    }
  };
  
  const leaveLiveStreamRoom = async (socket, data) => {
    try {
      const { liveStreamId } = data;
      const userId = socket.data.userId;
      
      socket.leave(`live-stream:${liveStreamId}`);
      
      const liveStream = await LiveStream.findById(liveStreamId);
      
      if (!liveStream) {
        socket.emit('error', { message: 'Live stream not found' });
        return;
      }

      const viewerIndex = liveStream.viewers.findIndex(viewer => viewer.user.toString() === userId.toString());

      if (viewerIndex !== -1) {
        // Mark the viewer as left
        liveStream.viewers[viewerIndex].leftAt = new Date();
        await liveStream.save();
      }
      
      // Notify everyone in the room, with the exact count
      const viewerCount = countViewers(liveStreamId, streamerOf(liveStream));
      socket.to(`live-stream:${liveStreamId}`).emit('live-stream:viewer-left', {
        userId,
        viewerCount,
      });
      broadcastViewerCount(liveStreamId, streamerOf(liveStream));
      
      socket.emit('live-stream:left', {
        liveStreamId,
      });
      
      console.log(`User ${userId} left live stream room ${liveStreamId}`);
    } catch (error) {
      console.error('Error leaving live stream:', error);
    }
  };
  
  const sendLiveStreamMessage = async (socket, data) => {
    try {
      const { liveStreamId, message } = data;
      const userId = socket.data.userId;
      
      socket.to(`live-stream:${liveStreamId}`).emit('live-stream:chat-message', {
        userId,
        user: socket.data.user,
        message,
        timestamp: new Date(),
      });
    } catch (error) {
      console.error('Error sending live stream message:', error);
    }
  };

  // ── Reactions (hearts / emojis) ─────────────────────────────────────────
  // Relayed to everyone else in the live (host + viewers). Only short emoji
  // strings are accepted (no text), only from sockets inside the room, and at
  // most REACTION_MAX per second per socket so nobody can flood the room.
  const REACTION_MAX = 8;
  const isEmoji = (value) =>
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 16 &&
    /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]/u.test(value) &&
    !/[\p{L}\p{N}]/u.test(value.replace(/[\u{1F1E6}-\u{1F1FF}]/gu, ''));

  const sendLiveStreamReaction = (socket, data) => {
    try {
      const liveStreamId = data && data.liveStreamId ? String(data.liveStreamId) : null;
      if (!liveStreamId || !socket.rooms.has(`live-stream:${liveStreamId}`)) return;
      if (!isEmoji(data.emoji)) return;

      const now = Date.now();
      const recent = (socket.data.reactionTimes || []).filter((t) => now - t < 1000);
      if (recent.length >= REACTION_MAX) return;
      recent.push(now);
      socket.data.reactionTimes = recent;

      socket.to(`live-stream:${liveStreamId}`).emit('live-stream:reaction', {
        liveStreamId,
        userId: socket.data.userId,
        emoji: data.emoji,
        timestamp: now,
      });
    } catch (error) {
      console.error('Error relaying live stream reaction:', error);
    }
  };

  // ── WebRTC signalling for live streams ──────────────────────────────────
  // The app's call service sends { consultationId: <liveStreamId>, to, from }.
  // A live stream is not a Consultation, so the consultation relays drop these.
  // Here we route them: to the named person when `to` is set, otherwise to the
  // room — and we always include consultationId so the app accepts them.
  const streamerCache = new Map(); // liveStreamId → streamer userId

  const resolveLiveId = (socket, data) => {
    if (!data) return null;
    if (data.liveStreamId) return String(data.liveStreamId);
    if (data.consultationId && socket.rooms.has(`live-stream:${data.consultationId}`)) {
      return String(data.consultationId);
    }
    return null;
  };

  const getStreamerId = async (liveStreamId) => {
    if (streamerCache.has(liveStreamId)) return streamerCache.get(liveStreamId);
    const ls = await LiveStream.findById(liveStreamId).select('streamer').lean();
    const id = ls?.streamer ? String(ls.streamer) : null;
    if (id) streamerCache.set(liveStreamId, id);
    return id;
  };

  const relay = (socket, event, liveStreamId, data, extra) => {
    const payload = {
      ...extra,
      liveStreamId,
      consultationId: liveStreamId,
      from: socket.data.userId,
      to: data.to || null,
      timestamp: new Date(),
    };
    if (data.to) {
      socket.to(`user:${data.to}`).emit(event, payload);
    } else {
      socket.to(`live-stream:${liveStreamId}`).emit(event, payload);
    }
  };

  const handleWebRTCOffer = (socket, data, callback) => {
    try {
      const liveStreamId = resolveLiveId(socket, data);
      if (!liveStreamId) return false;
      relay(socket, 'webrtc:offer', liveStreamId, data, { offer: data.offer, type: data.type || 'video' });
      if (typeof callback === 'function') callback({ success: true });
      return true;
    } catch (error) {
      console.error('Error forwarding webrtc offer for live stream:', error);
      if (typeof callback === 'function') callback({ success: false, error: error.message });
      return true;
    }
  };

  const handleWebRTCAnswer = (socket, data) => {
    try {
      const liveStreamId = resolveLiveId(socket, data);
      if (!liveStreamId) return false;
      relay(socket, 'webrtc:answer', liveStreamId, data, { answer: data.answer });
      return true;
    } catch (error) {
      console.error('Error forwarding webrtc answer for live stream:', error);
      return true;
    }
  };

  const handleWebRTCIceCandidate = (socket, data) => {
    try {
      const liveStreamId = resolveLiveId(socket, data);
      if (!liveStreamId) return false;
      relay(socket, 'webrtc:ice-candidate', liveStreamId, data, { candidate: data.candidate });
      return true;
    } catch (error) {
      console.error('Error forwarding webrtc ice candidate for live stream:', error);
      return true;
    }
  };

  // A viewer is ready → tell only the streamer (other viewers must not offer)
  const handleReadyToReceive = async (socket, data) => {
    try {
      const liveStreamId = resolveLiveId(socket, data);
      if (!liveStreamId) return false;
      const streamerId = await getStreamerId(liveStreamId);
      if (!streamerId || streamerId === String(socket.data.userId)) return true;
      socket.to(`user:${streamerId}`).emit('webrtc:ready-to-receive', {
        from: socket.data.userId,
        userId: socket.data.userId,
        liveStreamId,
        consultationId: liveStreamId,
        role: data.role || 'viewer',
        timestamp: new Date(),
      });
      return true;
    } catch (error) {
      console.error('Error forwarding ready-to-receive for live stream:', error);
      return true;
    }
  };

  const isLiveSignal = (socket, data) => !!resolveLiveId(socket, data);

  return {
    isLiveSignal,
    broadcastViewerCount,
    joinLiveStreamRoom,
    leaveLiveStreamRoom,
    sendLiveStreamMessage,
    sendLiveStreamReaction,
    handleWebRTCOffer,
    handleWebRTCAnswer,
    handleWebRTCIceCandidate,
    handleReadyToReceive,
  };
};
