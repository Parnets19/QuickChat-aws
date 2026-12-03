
const { LiveStream, User } = require('../models');

module.exports = (io) => {
  // Live stream socket handlers
  const joinLiveStreamRoom = async (socket, data) => {
    try {
      const { liveStreamId } = data;
      const userId = socket.data.userId;
      
      socket.join(`live-stream:${liveStreamId}`);
      console.log(`User ${userId} joined live stream room ${liveStreamId}`);

      // Join the room
      
      // Update the live stream viewers
      const liveStream = await LiveStream.findById(liveStreamId);
      
      if (!liveStream) {
        socket.emit('error', { message: 'Live stream not found' });
        return;
      }
      
      // Check if user is already in the viewers list
      const existingViewerIndex = liveStream.viewers.findIndex(viewer => viewer.user.toString() === userId.toString());
      
      if (existingViewerIndex === -1) {
        // Add the user as a new viewer
        liveStream.viewers.push({
          user: userId,
          joinedAt: new Date(),
        });
      } else {
        // If the user was a viewer who left, rejoin them
        liveStream.viewers[existingViewerIndex].leftAt = null;
      }
      
      await liveStream.save();
      
      // Notify everyone in the room that a user joined
      socket.to(`live-stream:${liveStreamId}`).emit('live-stream:viewer-joined', {
        userId,
        user: socket.data.user,
      });
      
      socket.emit('live-stream:joined', {
        liveStreamId,
        liveStream,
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
      
      // Notify everyone in the room
      socket.to(`live-stream:${liveStreamId}`).emit('live-stream:viewer-left', {
        userId,
      });
      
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
    joinLiveStreamRoom,
    leaveLiveStreamRoom,
    sendLiveStreamMessage,
    handleWebRTCOffer,
    handleWebRTCAnswer,
    handleWebRTCIceCandidate,
    handleReadyToReceive,
  };
};
