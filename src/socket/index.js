const jwt = require("jsonwebtoken");
const { User, Guest, Consultation } = require('../models');
const { logger } = require('../utils/logger');
const liveStreamSocket = require('./liveStreamSocket');

const onlineUsers = new Map(); // userId -> socketIds[]
const callTimeouts = new Map(); // consultationId -> timeoutId
const offlineTimeouts = new Map(); // userId -> timeoutId (for debouncing offline status)
const activeChatRooms = new Map(); // userId -> consultationId (tracks which chat room user is actively viewing)

const initializeSocket = (io) => {
  // Authentication middleware
  io.use(async (socket, next) => {
    try {
      console.log(
        "Socket authentication attempt from:",
        socket.handshake.address
      );
      const token = socket.handshake.auth.token;

      // Allow unauthenticated connections for support chat guests
      if (!token) {
        const isSupportGuest = socket.handshake.auth.supportGuest === true;
        if (isSupportGuest) {
          socket.data.userId = `guest_${socket.id}`;
          socket.data.user = { isGuest: true, isSupportGuest: true };
          console.log("Socket: unauthenticated support guest connected");
          return next();
        }
        console.log("Socket authentication failed: No token provided");
        return next(new Error("Authentication error: No token provided"));
      }

      console.log("Socket token received, length:", token.length);
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      console.log("Socket token decoded successfully for user:", decoded.id);

      // Admin accounts (Admin model): watch lives, support room, admin badges.
      // Same rule as the REST login check (middlewares/auth.js).
      if (decoded.isAdmin && !decoded.mobile) {
        const Admin = require('../models/Admin.model');
        const admin = await Admin.findById(decoded.id).lean();
        if (!admin || admin.isActive === false) {
          return next(new Error("Admin not found"));
        }
        socket.data.userId = String(admin._id);
        socket.data.user = {
          _id: admin._id,
          fullName: admin.name || admin.fullName || 'Admin',
          email: admin.email,
          role: 'admin',
          isAdmin: true,
          isAdminAccount: true,
          isServiceProvider: false,
        };
        return next();
      }
      // Handle guest users
      if (decoded.isGuest) {
        // Fetch guest details from database
        const guest = await Guest.findById(decoded.id);
        if (!guest) {
          console.log(
            "Socket authentication failed: Guest not found for ID:",
            decoded.id
          );
          return next(new Error("Guest not found"));
        }
        if (guest.status === "deleted") {
          return next(new Error("Account deleted"));
        }

        console.log(
          "Socket authentication successful for guest user:",
          guest.name
        );
        socket.data.userId = decoded.id;
        socket.data.user = {
          _id: decoded.id,
          fullName: guest.name,
          mobile: guest.mobile,
          isGuest: true,
          isServiceProvider: false,
        };
        return next();
      }

      // Handle regular users
      const user = await User.findById(decoded.id);

      if (!user) {
        console.log(
          "Socket authentication failed: User not found for ID:",
          decoded.id
        );
        return next(new Error("User not found"));
      }
      if (user.isDeleted || user.status === "deleted") {
        return next(new Error("Account deleted"));
      }

      console.log("Socket authentication successful for user:", user.fullName);
      socket.data.userId = user._id.toString();
      socket.data.user = user;
      next();
    } catch (error) {
      console.error("Socket authentication error:", error.message);
      next(new Error("Authentication error: " + error.message));
    }
  });

  io.on("connection", (socket) => {
    const userId = socket.data.userId;
    const userName = socket.data.user?.fullName || "Unknown";
    console.log(
      `Socket connection established for user: ${userName} (${userId})`
    );
    logger.info(`User connected: ${userId}`);

    // Add user to online users
    if (onlineUsers.has(userId)) {
      onlineUsers.get(userId).push(socket.id);
    } else {
      onlineUsers.set(userId, [socket.id]);
    }

    // Clear any pending offline timeout for this user
    if (offlineTimeouts.has(userId)) {
      clearTimeout(offlineTimeouts.get(userId));
      offlineTimeouts.delete(userId);
      console.log(
        `🔄 Cleared offline timeout for user ${userId} (reconnected)`
      );
    }

    // Update user online status (only for regular users, not guests)
    if (!socket.data.user?.isGuest) {
      User.findByIdAndUpdate(userId, {
        isOnline: true,
        lastActive: new Date(),
      }).exec();
    }

    // Send online status to all connections
    socket.broadcast.emit("user:online", {
      userId,
      consultationStatus: socket.data.user?.consultationStatus || "available",
    });

    // Join user's personal room for global notifications
    socket.join(`user:${userId}`);
    console.log(`User ${userId} joined personal room: user:${userId}`);

    // Live-stream handlers (created early: the call signalling handlers below
    // use liveSignal() to leave live-stream traffic to liveStreamSocket)
    const liveStreamHandlers = liveStreamSocket(io);
    const liveSignal = (data) => liveStreamHandlers.isLiveSignal(socket, data);
    // Handle consultation join with duplicate prevention
    socket.on("consultation:join", async (data) => {
      try {
        const consultation = await Consultation.findById(data.consultationId);
        if (!consultation) {
          socket.emit("error", { message: "Consultation not found" });
          return;
        }
        // Someone ADDED to the call joined: start billing them to whoever added them
        if (String(consultation.user) !== String(userId) && String(consultation.provider) !== String(userId)) {
          require("../utils/conferenceBilling")
            .markParticipantJoined(data.consultationId, userId)
            .catch((e) => console.error("Conference join billing error:", e.message));
        }

        // Check if user is part of consultation (handle guest users)
        const consultationUserId =
          typeof consultation.user === "string"
            ? consultation.user
            : consultation.user.toString();
        const consultationProviderId = consultation.provider.toString();
        // People ADDED to the call (conference) may join too, unless they left
        const isInvitedParticipant = (consultation.participants || []).some(
          (p) => String(p.userId) === String(userId) && !p.leftAt
        );
        if (
          consultationUserId !== userId &&
          consultationProviderId !== userId &&
          !isInvitedParticipant
        ) {
          socket.emit("error", { message: "Unauthorized" });
          return;
        }

        // Check if user is already in the room to prevent duplicates
        const room = io.sockets.adapter.rooms.get(
          `consultation:${data.consultationId}`
        );
        const isAlreadyInRoom = room && Array.from(room).includes(socket.id);

        if (isAlreadyInRoom) {
          console.log(
            `User ${userId} already in consultation room, skipping duplicate join`
          );
          // Still send confirmation but don't notify others
          const isProvider = consultationProviderId === userId;
          socket.emit("consultation:joined", {
            consultationId: data.consultationId,
            isProvider: isProvider,
            participantCount: room.size,
          });
          return;
        }

        socket.join(`consultation:${data.consultationId}`);

        // Get updated room info after joining
        const updatedRoom = io.sockets.adapter.rooms.get(
          `consultation:${data.consultationId}`
        );
        const participantCount = updatedRoom ? updatedRoom.size : 1;

        // Determine user role - handle provider-to-provider consultations AND guest users
        let isProvider = consultationProviderId === userId;

        // CRITICAL FIX: Handle guest users properly
        // Guest users are always clients (never providers), so if this is a guest, they're definitely not the provider
        if (socket.user?.isGuest) {
          console.log(`🔍 SOCKET DEBUG - Guest user detected: ${userId}, setting as client`);
          isProvider = false;
        } else {
          // For regular users, check if they match the provider ID
          isProvider = consultationProviderId === userId;
        }

        // For provider-to-provider consultations, use consultation-specific roles
        if (consultation.isProviderToProvider) {
          console.log(
            `🔍 SOCKET DEBUG - Provider-to-provider consultation detected`
          );

          // Check consultation-specific role from participantRoles
          if (consultation.participantRoles) {
            if (consultationUserId === userId) {
              // This is the booking provider (user field) - they are the client in this consultation
              isProvider =
                consultation.participantRoles.bookingProvider === "provider";
              console.log(
                `🔍 SOCKET DEBUG - Booking provider role: ${consultation.participantRoles.bookingProvider}`
              );
            } else if (consultationProviderId === userId) {
              // This is the booked provider (provider field) - they are the provider in this consultation
              isProvider =
                consultation.participantRoles.bookedProvider === "provider";
              console.log(
                `🔍 SOCKET DEBUG - Booked provider role: ${consultation.participantRoles.bookedProvider}`
              );
            }
          }

          console.log(
            `🔍 SOCKET DEBUG - Provider-to-provider role determination:`,
            {
              userId,
              consultationUserId,
              consultationProviderId,
              finalIsProvider: isProvider,
              bookingProviderRole:
                consultation.participantRoles?.bookingProvider,
              bookedProviderRole: consultation.participantRoles?.bookedProvider,
            }
          );
        }

        console.log(
          `✅ User joined consultation: ${userId} as ${
            isProvider ? "provider" : "client"
          } (${participantCount} participants)`
        );

        socket.emit("consultation:joined", {
          consultationId: data.consultationId,
          isProvider: isProvider,
          participantCount: participantCount,
          isProviderToProvider: consultation.isProviderToProvider || false,
        });

        // Only notify others if this is a new join and there are other participants
        if (participantCount > 1) {
          socket
            .to(`consultation:${data.consultationId}`)
            .emit("participant:joined", {
              userId: userId,
              isProvider: isProvider,
              participantCount: participantCount,
            });
        }

        logger.info(
          `User ${userId} joined consultation ${data.consultationId} as ${
            isProvider ? "provider" : "client"
          } (${participantCount} total participants)`
        );
      } catch (error) {
        console.error("Error in consultation join:", error);
        socket.emit("error", { message: "Failed to join consultation" });
      }
    });

    // Handle consultation start
    socket.on("consultation:start", async (data) => {
      try {
        const consultation = await Consultation.findById(data.consultationId);

        if (!consultation || consultation.provider.toString() !== userId) {
          socket.emit("error", { message: "Unauthorized" });
          return;
        }

        consultation.status = "ongoing";
        consultation.startTime = new Date();
        await consultation.save();

        // Mark provider as busy for all consultation types
        await User.findByIdAndUpdate(consultation.provider, {
          consultationStatus: "busy",
          isInCall: true,
          currentConsultationId: consultation._id,
        });

        io.to(`consultation:${data.consultationId}`).emit(
          "consultation:started",
          {
            consultationId: data.consultationId,
            startTime: consultation.startTime,
          }
        );

        logger.info(`Consultation started: ${data.consultationId}`);
      } catch (error) {
        socket.emit("error", { message: "Failed to start consultation" });
      }
    });

    // Handle incoming call notification (ring system)
    // NOTE: Ring notifications are now handled by real-time billing controller
    // This socket handler is disabled to prevent duplicate notifications
    socket.on("consultation:ring", async (data) => {
      console.log(
        "⚠️ DEPRECATED: consultation:ring event received - notifications now handled by real-time billing controller"
      );
      console.log("📋 Consultation ID:", data.consultationId);
      console.log(
        "💡 Ring notifications are sent automatically when consultation starts via real-time billing"
      );

      // This handler is intentionally disabled to prevent duplicate notifications
      // The real-time billing controller now handles all incoming call notifications
    });

    // Handle chat message
    socket.on("consultation:message", async (data) => {
      try {
        console.log("📨 BACKEND: Received message data:", data);
        console.log("📨 BACKEND: Message type:", data.type);
        console.log("📨 BACKEND: Has file:", !!data.file);
        if (data.file) {
          console.log("📨 BACKEND: File details:", data.file);
        }

        // ✅ CHECK IF SENDER IS ACTIVE/ONLINE
        const senderSockets = onlineUsers.get(userId);
        const isSenderOnline = senderSockets && senderSockets.length > 0;
        
        if (!isSenderOnline) {
          console.log(`❌ BACKEND: User ${userId} is not active/online, cannot send message`);
          socket.emit("error", { 
            message: "You must be online to send messages",
            code: "USER_OFFLINE"
          });
          return;
        }
        
        console.log(`✅ BACKEND: Sender ${userId} is active with ${senderSockets.length} socket(s)`);

        const consultation = await Consultation.findById(data.consultationId);

        if (!consultation) {
          console.log(
            "❌ BACKEND: Consultation not found:",
            data.consultationId
          );
          socket.emit("error", { message: "Consultation not found" });
          return;
        }

        // Check if user is part of consultation (handle guest users)
        const consultationUserId =
          typeof consultation.user === "string"
            ? consultation.user
            : consultation.user.toString();
        const consultationProviderId = consultation.provider.toString();

        if (
          consultationUserId !== userId &&
          consultationProviderId !== userId
        ) {
          console.log("❌ BACKEND: Unauthorized user:", userId);
          socket.emit("error", { message: "Unauthorized" });
          return;
        }

        // Get sender information for proper notifications
        let senderUser = socket.data.user; // Use already loaded user data
        let senderName = "User";
        let senderAvatar = null;

        if (socket.data.user?.isGuest) {
          // Handle guest users
          senderName =
            socket.data.user.fullName || socket.data.user.name || "Guest User";
        } else {
          // Handle regular users - use socket.data.user instead of querying again
          senderName = senderUser
            ? senderUser.fullName ||
              senderUser.name ||
              `${senderUser.firstName || ""} ${
                senderUser.lastName || ""
              }`.trim() ||
              "User"
            : "User";
          senderAvatar = senderUser?.profilePhoto || null;
        }

        // Create unique message ID to prevent duplicates
        // Note: Mongoose will auto-generate _id as ObjectId
        const messageData = {
          sender: userId,
          senderName: senderName,
          senderAvatar: senderAvatar,
          message: data.message,
          timestamp: new Date(),
          type: data.type || "text",
          file: data.file || null,  
          status: "delivered",
          readBy: [], // Track who has read this message
        };

        console.log("📨 BACKEND: Saving message data:", messageData);

        consultation.messages.push(messageData);

        // Update last message timestamp for conversation sorting
        consultation.lastMessageAt = new Date();

        await consultation.save();

        // Get the saved message with auto-generated _id
        const savedMessage =
          consultation.messages[consultation.messages.length - 1];

        console.log(
          "📨 BACKEND: Broadcasting message to room:",
          `consultation:${data.consultationId}`
        );

        // FIXED: Only broadcast once to consultation room
        // Remove duplicate emissions that were causing 3x message display
        io.to(`consultation:${data.consultationId}`).emit(
          "consultation:message",
          savedMessage.toObject() // Use the saved message with proper _id
        );

        // Send targeted notifications to users not in the consultation room
        const otherUserId =
          consultationUserId === userId
            ? consultationProviderId
            : consultationUserId;

        // Check if other user is online AND in this specific chat room
        const otherUserSockets = onlineUsers.get(otherUserId);
        const isOtherUserOnline = otherUserSockets && otherUserSockets.length > 0;
        const otherUserActiveRoom = activeChatRooms.get(otherUserId);
        const isOtherUserInThisChat = otherUserActiveRoom === data.consultationId;

        console.log(`🔍 Checking if user ${otherUserId} needs push notification:`, {
          hasSocketsInMap: !!otherUserSockets,
          socketCount: otherUserSockets ? otherUserSockets.length : 0,
          isOnline: isOtherUserOnline,
          activeRoom: otherUserActiveRoom,
          thisConsultationId: data.consultationId,
          isInThisChat: isOtherUserInThisChat,
          shouldSendPush: !isOtherUserOnline || !isOtherUserInThisChat,
          allOnlineUsers: Array.from(onlineUsers.keys())
        });

        // Update unread count for the other user
        const unreadCountUpdate = {
          consultationId: data.consultationId,
          unreadCount: 1,
          lastMessage: {
            message: data.message,
            timestamp: savedMessage.timestamp,
            senderName: senderName,
          },
        };

        // Send notification to other user's personal room
        io.to(`user:${otherUserId}`).emit(
          "chat:unreadUpdate",
          unreadCountUpdate
        );

        // Send push notification data
        const notificationData = {
          senderId: userId,
          senderName: senderName,
          senderAvatar: senderAvatar,
          receiverId: otherUserId,
          message: data.message,
          consultationId: data.consultationId,
          timestamp: savedMessage.timestamp.toISOString(),
          type: "consultation_message",
        };

        io.to(`user:${otherUserId}`).emit(
          "chat:notification",
          notificationData
        );

        // 🔔 ALWAYS SEND PUSH NOTIFICATION FOR CHAT MESSAGES
        // Let the mobile app decide whether to show it based on foreground state
        // This ensures notifications work even if app is in background or device is locked
        console.log(`📱 Sending push notification for chat message to user ${otherUserId}`);
        console.log(`📊 User status: online=${isOtherUserOnline}, inThisChat=${isOtherUserInThisChat}`);
        
        try {
          const notificationTemplates = require('../utils/notificationTemplates');
          
          // Determine user type
          let userType = 'user';
          const Guest = require('../models/Guest.model');
          const isGuest = await Guest.findById(otherUserId);
          if (isGuest) {
            userType = 'guest';
            console.log(`👤 User ${otherUserId} is a GUEST`);
          } else {
            console.log(`👤 User ${otherUserId} is a REGULAR USER`);
          }
          
          console.log(`📤 Sending notification to ${userType}:`, {
            userId: otherUserId,
            title: `New message from ${senderName}`,
            message: data.message.substring(0, 50),
            consultationId: data.consultationId
          });
          
          // Send custom notification for chat message (push only, don't save to notifications DB)
          await notificationTemplates.custom(
            otherUserId,
            userType,
            `New message from ${senderName}`,
            data.message.length > 50 ? data.message.substring(0, 50) + '...' : data.message,
            'consultation',
            {
              consultationId: data.consultationId,
              senderId: userId,
              senderName: senderName,
              messageType: data.type || 'text',
              action: 'new_message'
            },
            io,
            { saveToDatabase: false }
          );
          console.log(`✅ Push notification sent to user ${otherUserId}`);
        } catch (notifError) {
          console.error('❌ Failed to send chat push notification:', notifError);
          console.error('❌ Error details:', notifError.stack);
        }

        logger.info(
          `Message sent in consultation ${data.consultationId} - Type: ${
            savedMessage.type
          }, Has file: ${!!savedMessage.file}`
        );
      } catch (error) {
        console.error("❌ BACKEND: Error handling message:", error);
        socket.emit("error", { message: "Failed to send message" });
      }
    });

    // Handle message read status
    socket.on("consultation:markAsRead", async (data) => {
      try {
        const { consultationId, messageIds } = data;

        const consultation = await Consultation.findById(consultationId);
        if (!consultation) {
          socket.emit("error", { message: "Consultation not found" });
          return;
        }

        // Check if user is part of consultation
        const consultationUserId =
          typeof consultation.user === "string"
            ? consultation.user
            : consultation.user.toString();
        const consultationProviderId = consultation.provider.toString();

        if (
          consultationUserId !== userId &&
          consultationProviderId !== userId
        ) {
          socket.emit("error", { message: "Unauthorized" });
          return;
        }

        // Mark messages as read
        let updated = false;
        consultation.messages.forEach((msg) => {
          if (
            messageIds.includes(msg._id.toString()) ||
            messageIds.includes(msg._id)
          ) {
            if (!msg.readBy) msg.readBy = [];
            if (!msg.readBy.includes(userId)) {
              msg.readBy.push(userId);
              updated = true;
            }
          }
        });

        if (updated) {
          await consultation.save();

          // Broadcast read status to other participants
          socket
            .to(`consultation:${consultationId}`)
            .emit("consultation:messagesRead", {
              messageIds,
              readBy: userId,
              readByName:
                socket.data.user?.fullName || socket.data.user?.name || "User",
            });

          // Update unread count for the reader
          io.to(`user:${userId}`).emit("chat:unreadUpdate", {
            consultationId,
            unreadCount: 0, // Reset unread count
            markAsRead: true,
          });
        }

        console.log(`Messages marked as read by user ${userId}`);
      } catch (error) {
        console.error("Error marking messages as read:", error);
        socket.emit("error", { message: "Failed to mark messages as read" });
      }
    });

    // Handle manual call cancellation during ringing phase
    socket.on("consultation:cancel", async (data) => {
      try {
        console.log(
          `📞 BACKEND: User ${userId} is cancelling consultation ${data.consultationId} during ringing`
        );

        const consultation = await Consultation.findById(data.consultationId);

        if (!consultation) {
          socket.emit("error", { message: "Consultation not found" });
          return;
        }

        // Either party can cancel during ringing
        const consultationUserId =
          typeof consultation.user === "string"
            ? consultation.user
            : consultation.user.toString();
        const consultationProviderId = consultation.provider.toString();

        if (
          consultationUserId !== userId &&
          consultationProviderId !== userId
        ) {
          socket.emit("error", { message: "Unauthorized" });
          return;
        }

        // Cancellable while it is still RINGING: not answered yet. Calls are
        // created with status "ongoing" right away, so checking for
        // "pending" only (the old rule) rejected every cancel during ringing
        // and the other phone kept ringing.
        const stillRinging =
          ["pending", "ongoing"].includes(consultation.status) &&
          !consultation.providerAccepted &&
          !consultation.bothSidesAcceptedAt &&
          !consultation.webrtcConnectedAt;
        if (stillRinging) {
          // Stop the no-answer timer for this call
          const ringTimer = callTimeouts.get(String(data.consultationId));
          if (ringTimer) {
            clearTimeout(ringTimer);
            callTimeouts.delete(String(data.consultationId));
          }
          consultation.status = "cancelled";
          consultation.endTime = new Date();
          consultation.endReason = "manual_cancel";
          consultation.duration = 0;
          consultation.totalAmount = 0;
          await consultation.save();

          // Get the user who cancelled
          const cancellingUser = await User.findById(userId).select('fullName name');
          const cancelledByName = cancellingUser?.fullName || cancellingUser?.name || 'User';
          
          // Determine if cancelled by provider or client
          const cancelledByRole = consultationProviderId === userId ? 'provider' : 'client';

          const cancelEventData = {
            consultationId: data.consultationId,
            reason: "manual_cancel",
            message: `Call cancelled by ${cancelledByName}`,
            timestamp: new Date(),
            cancelledBy: cancelledByRole,
            cancelledByUserId: userId,
            cancelledByName: cancelledByName,
          };

          console.log(`📞 BACKEND: Broadcasting cancellation to all parties:`, cancelEventData);

          // Notify via consultation room
          io.to(`consultation:${data.consultationId}`).emit(
            "consultation:cancelled",
            cancelEventData
          );

          // Also send to individual user rooms to ensure delivery
          const otherUserId =
            consultationUserId === userId
              ? consultationProviderId
              : consultationUserId;

          io.to(`user:${otherUserId}`).emit("consultation:cancelled", cancelEventData);
          io.to(`user:${userId}`).emit("consultation:cancelled", cancelEventData);

          console.log(
            `✅ BACKEND: Call cancellation notifications sent to both parties (user:${userId} and user:${otherUserId})`
          );
          // The other phone may be ringing in the background / on the lock
          // screen, where socket events don't arrive. A data push stops the
          // native ringtone + full-screen call and shows "Missed call".
          // Only when the CALLER hung up (a provider declining is not a missed call).
          if (cancelledByRole === "client") require("../utils/missedCall")
            .sendMissedCallNotification({
              consultationId: data.consultationId,
              recipientId: otherUserId,
              callerId: userId,
              callerName: cancelledByName,
              callType: consultation.type,
              io,
            })
            .catch((e) => console.error("Cancel push failed:", e?.message));
        } else {
          console.log(
            `⚠️ Cannot cancel consultation - status is ${consultation.status}`
          );
          socket.emit("error", { 
            message: "Call cannot be cancelled at this stage" 
          });
        }
      } catch (error) {
        console.error("❌ BACKEND: Error cancelling consultation:", error);
        socket.emit("error", { message: "Failed to cancel consultation" });
      }
    });

    // Handle consultation end - ENHANCED FOR BILATERAL TERMINATION WITH BILLING
    socket.on("consultation:end", async (data) => {
      try {
        console.log(
          `🛑 BACKEND: User ${userId} is ending consultation ${data.consultationId}`
        );

        const consultation = await Consultation.findById(data.consultationId);

        if (!consultation) {
          socket.emit("error", { message: "Consultation not found" });
          return;
        }

        // Either party can end the consultation (handle guest users)
        const consultationUserId =
          typeof consultation.user === "string"
            ? consultation.user
            : consultation.user.toString();
        const consultationProviderId = consultation.provider.toString();

        if (
          consultationUserId !== userId &&
          consultationProviderId !== userId
        ) {
          socket.emit("error", { message: "Unauthorized" });
          return;
        }

        // Call with 3+ people: hanging up = this person leaves; the others carry on
        if (consultation.status === "ongoing") {
          const conferenceCall = require("../utils/conferenceCall");
          const leave = await conferenceCall.handleLeave(data.consultationId, userId, io).catch((e) => {
            console.error("Conference leave error:", e.message);
            return { handled: false };
          });
          if (leave.handled && !leave.endWholeCall) {
            socket.leave(`consultation:${data.consultationId}`);
            return;
          }
          if (leave.handled && leave.endWholeCall) {
            socket.leave(`consultation:${data.consultationId}`);
            await conferenceCall.endWholeCall(data.consultationId, io, "everyone_left");
            return;
          }
        }
        // CRITICAL FIX: Call the billing controller to process billing properly
        // This ensures wallet deduction, provider credit, and transaction records
        if (consultation.status === "ongoing") {
          console.log("💰 SOCKET: Calling billing controller to process final billing...");
          
          // Import the billing controller
          const { endConsultation: endConsultationWithBilling } = require('../controllers/realTimeBilling.controller');
          
          // Create a mock request/response to call the controller
          const mockReq = {
            body: { consultationId: data.consultationId },
            user: { id: userId, _id: userId },
            skipConferenceLeave: true, // already handled above
          };
          
          const mockRes = {
            json: (data) => {
              console.log("✅ SOCKET: Billing processed successfully:", data);
              return data;
            },
            status: (code) => ({
              json: (data) => {
                console.log(`⚠️ SOCKET: Billing response status ${code}:`, data);
                return data;
              }
            })
          };
          
          // Call the billing controller to process billing
          await endConsultationWithBilling(mockReq, mockRes);
          
          // Reload consultation to get updated values
          await consultation.reload();
          
        } else if (
          ["no_answer", "cancelled", "missed"].includes(consultation.status)
        ) {
          console.log(
            `⚠️ Not overriding consultation status '${consultation.status}' - keeping system-set status`
          );
          // Don't change the status, but still update provider availability
        }

        // Mark provider as no longer busy
        // Check if provider has any other ongoing consultations
        const ongoingConsultations = await Consultation.countDocuments({
          provider: consultation.provider,
          status: "ongoing",
          _id: { $ne: consultation._id }, // Exclude current consultation
        });

        const newStatus = ongoingConsultations > 0 ? "busy" : "available";

        await User.findByIdAndUpdate(consultation.provider, {
          consultationStatus: newStatus,
          isInCall: ongoingConsultations > 0,
          currentConsultationId:
            ongoingConsultations > 0
              ? consultation.currentConsultationId
              : null,
        });

        console.log(
          `📱 Provider ${consultation.provider} status updated to: ${newStatus} (${ongoingConsultations} ongoing consultations)`
        );

        console.log(
          `✅ BACKEND: Consultation ${data.consultationId} status: ${consultation.status}`
        );

        // BILATERAL TERMINATION FIX: Notify ALL participants in BOTH room formats
        console.log(
          `🛑 BACKEND: Broadcasting consultation end to ALL room formats for bilateral termination`
        );

        // Get the user who ended the call
        const endingUser = await User.findById(userId).select('fullName name');
        const endedByName = endingUser?.fullName || endingUser?.name || 'User';
        
        // Determine if ended by provider or client
        const endedByRole = consultationProviderId === userId ? 'provider' : 'client';

        const endEventData = {
          consultationId: data.consultationId,
          endTime: consultation.endTime,
          duration: consultation.duration,
          totalAmount: consultation.totalAmount,
          endedBy: endedByRole,
          endedByUserId: userId,
          endedByName: endedByName,
          consultation: consultation, // Include full consultation data
        };

        // Send to mobile app format room
        io.to(`consultation:${data.consultationId}`).emit(
          "consultation:ended",
          endEventData
        );

        // Send to web app format room
        io.to(`billing:${data.consultationId}`).emit(
          "consultation:ended",
          endEventData
        );

        // Also send to individual user rooms to ensure delivery
        const otherUserId =
          consultationUserId === userId
            ? consultationProviderId
            : consultationUserId;

        io.to(`user:${otherUserId}`).emit("consultation:ended", endEventData);

        console.log(
          `✅ BACKEND: Bilateral termination events sent to all room formats and user rooms`
        );

        // Force disconnect all sockets in consultation rooms
        const consultationRoom = io.sockets.adapter.rooms.get(
          `consultation:${data.consultationId}`
        );
        const billingRoom = io.sockets.adapter.rooms.get(
          `billing:${data.consultationId}`
        );

        if (consultationRoom) {
          console.log(
            `🛑 BACKEND: Force disconnecting ${consultationRoom.size} clients from consultation room`
          );
          consultationRoom.forEach((socketId) => {
            const clientSocket = io.sockets.sockets.get(socketId);
            if (clientSocket) {
              clientSocket.leave(`consultation:${data.consultationId}`);
              console.log(
                `🛑 BACKEND: Removed socket ${socketId} from consultation room`
              );
            }
          });
        }

        if (billingRoom) {
          console.log(
            `🛑 BACKEND: Force disconnecting ${billingRoom.size} clients from billing room`
          );
          billingRoom.forEach((socketId) => {
            const clientSocket = io.sockets.sockets.get(socketId);
            if (clientSocket) {
              clientSocket.leave(`billing:${data.consultationId}`);
              console.log(
                `🛑 BACKEND: Removed socket ${socketId} from billing room`
              );
            }
          });
        }

        logger.info(
          `Consultation ended by user ${userId}: ${data.consultationId} - bilateral termination completed`
        );
      } catch (error) {
        console.error("❌ BACKEND: Error ending consultation:", error);
        socket.emit("error", { message: "Failed to end consultation" });
      }
    });

    // UNIFIED WebRTC OFFER HANDLER - Supports both mobile and web formats
    const handleWebRTCOffer = (data, callback) => {
      if (liveSignal(data)) return; // live stream → handled by liveStreamSocket
      try {
        // Get room info to check if other party is connected
        const room = io.sockets.adapter.rooms.get(
          `consultation:${data.consultationId}`
        );
        const participantCount = room ? room.size : 0;
        const roomMembers = room ? Array.from(room) : [];

        console.log(
          `📞 WebRTC offer received from ${userId} for consultation ${data.consultationId}`
        );
        console.log(
          `📊 Room info: ${participantCount} participants, socket IDs: ${roomMembers.join(
            ", "
          )}`
        );

        // Log if this is an upgrade offer
        if (data.isUpgrade) {
          console.log(
            `📹 BACKEND: Video upgrade offer detected from ${userId}`
          );
        }

        if (participantCount < 2) {
          console.log(
            `⚠️ Cannot forward offer - only ${participantCount} participant(s) in room`
          );
          if (callback)
            callback({
              success: false,
              error: "No other participant connected",
            });
          return;
        }

        // Get list of socket IDs in room (excluding sender)
        const recipientSockets = roomMembers.filter((id) => id !== socket.id);
        console.log(
          `📤 Broadcasting offer to ${
            recipientSockets.length
          } recipient(s): ${recipientSockets.join(", ")}`
        );

        // CROSS-PLATFORM FIX: Send WebRTC offer to both room formats AND both event formats
        const offerData = {
          offer: data.offer,
          from: userId,
          consultationId: data.consultationId, // Include consultationId for verification
          isUpgrade: data.isUpgrade, // Forward the upgrade flag
        };

        // Send to mobile format (consultation room, webrtc: events)
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("webrtc:offer", offerData);

        // Send to web format (billing room, plain events)
        socket.to(`billing:${data.consultationId}`).emit("offer", offerData);
        socket
          .to(`billing:${data.consultationId}`)
          .emit("webrtc:offer", offerData);

        // Also send to consultation room with web format for cross-compatibility
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("offer", offerData);

        console.log(
          `✅ WebRTC offer forwarded to ALL room and event formats for maximum compatibility`
        );
        if (callback) callback({ success: true });
      } catch (error) {
        console.error("Error handling WebRTC offer:", error);
        if (callback) callback({ success: false, error: error.message });
      }
    };

    // Handle WebRTC signaling for audio/video calls - BOTH FORMATS
    socket.on("webrtc:offer", handleWebRTCOffer); // Mobile format
    socket.on("offer", handleWebRTCOffer); // Web format

    // UNIFIED WebRTC ANSWER HANDLER - Supports both mobile and web formats
    const handleWebRTCAnswer = (data, callback) => {
      if (liveSignal(data)) return; // live stream → handled by liveStreamSocket
      try {
        const room = io.sockets.adapter.rooms.get(
          `consultation:${data.consultationId}`
        );
        const participantCount = room ? room.size : 0;
        const roomMembers = room ? Array.from(room) : [];
        const recipientSockets = roomMembers.filter((id) => id !== socket.id);

        console.log(
          `📞 WebRTC answer received from ${userId} for consultation ${data.consultationId}`
        );
        console.log(
          `📊 Room info: ${participantCount} participants, broadcasting to ${recipientSockets.length} recipient(s)`
        );

        // Log if this is an upgrade answer
        if (data.isUpgrade) {
          console.log(
            `📹 BACKEND: Video upgrade answer detected from ${userId}`
          );
        }

        // CROSS-PLATFORM FIX: Send WebRTC answer to both room formats AND both event formats
        const answerData = {
          answer: data.answer,
          from: userId,
          consultationId: data.consultationId, // Include consultationId for verification
          isUpgrade: data.isUpgrade, // Forward the upgrade flag
        };

        // Send to mobile format (consultation room, webrtc: events)
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("webrtc:answer", answerData);

        // Send to web format (billing room, plain events)
        socket.to(`billing:${data.consultationId}`).emit("answer", answerData);
        socket
          .to(`billing:${data.consultationId}`)
          .emit("webrtc:answer", answerData);

        // Also send to consultation room with web format for cross-compatibility
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("answer", answerData);

        console.log(
          `✅ WebRTC answer forwarded to ALL room and event formats for maximum compatibility`
        );
        if (callback) callback({ success: true });
      } catch (error) {
        console.error("Error handling WebRTC answer:", error);
        if (callback) callback({ success: false, error: error.message });
      }
    };

    socket.on("webrtc:answer", handleWebRTCAnswer); // Mobile format
    socket.on("answer", handleWebRTCAnswer); // Web format

    // UNIFIED WebRTC ICE CANDIDATE HANDLER - Supports both mobile and web formats
    const handleWebRTCIceCandidate = (data, callback) => {
      if (liveSignal(data)) return; // live stream → handled by liveStreamSocket
      try {
        // CROSS-PLATFORM FIX: Send ICE candidates to both room formats AND both event formats
        const candidateData = {
          candidate: data.candidate,
          from: userId,
          consultationId: data.consultationId,
        };

        // Send to mobile format (consultation room, webrtc: events)
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("webrtc:ice-candidate", candidateData);

        // Send to web format (billing room, plain events)
        socket
          .to(`billing:${data.consultationId}`)
          .emit("ice-candidate", candidateData);
        socket
          .to(`billing:${data.consultationId}`)
          .emit("webrtc:ice-candidate", candidateData);

        // Also send to consultation room with web format for cross-compatibility
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("ice-candidate", candidateData);

        if (callback) callback({ success: true });
      } catch (error) {
        console.error("Error handling ICE candidate:", error);
        if (callback) callback({ success: false, error: error.message });
      }
    };

    socket.on("webrtc:ice-candidate", handleWebRTCIceCandidate); // Mobile format
    socket.on("ice-candidate", handleWebRTCIceCandidate); // Web format

    // BILLING SAFETY: Record the exact moment WebRTC actually connected.
    // This is used as the TRUE billing start time in endConsultation.
    // If this event never arrives (call failed to connect), webrtcConnectedAt
    // stays null and endConsultation charges nothing — protecting the client.
    socket.on("webrtc:connected", async (data) => {
      try {
        const { consultationId, connectedAt } = data;
        if (!consultationId) return;

        const Consultation = require('../models/Consultation.model');
        const consultation = await Consultation.findById(consultationId);
        if (!consultation) return;

        // Only set once — don't overwrite if already set
        if (!consultation.webrtcConnectedAt) {
          consultation.webrtcConnectedAt = connectedAt ? new Date(connectedAt) : new Date();
          await consultation.save();
          console.log(`✅ BILLING: webrtcConnectedAt recorded for ${consultationId}:`, consultation.webrtcConnectedAt);
        }
      } catch (err) {
        console.error('❌ Error recording webrtcConnectedAt:', err?.message);
      }
    });

    // CRITICAL FIX: Handle ready-to-receive signal from answerer
    socket.on("webrtc:ready-to-receive", (data) => {
      if (liveSignal(data)) return; // live stream → handled by liveStreamSocket
      try {
        console.log(
          `📢 User ${userId} is ready to receive offers for consultation ${data.consultationId}`
        );

        // Broadcast ready signal to other participants (the initiator)
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("webrtc:ready-to-receive", {
            from: userId,
            consultationId: data.consultationId,
            role: data.role,
            timestamp: data.timestamp,
          });

        // Also send to billing room for web compatibility
        socket
          .to(`billing:${data.consultationId}`)
          .emit("webrtc:ready-to-receive", {
            from: userId,
            consultationId: data.consultationId,
            role: data.role,
            timestamp: data.timestamp,
          });

        console.log(
          `✅ Ready-to-receive signal forwarded to initiator for consultation ${data.consultationId}`
        );
      } catch (error) {
        console.error("Error handling ready-to-receive signal:", error);
      }
    });

    // Handle video upgrade notification
    socket.on("consultation:upgrade-to-video", (data) => {
      try {
        console.log(
          `📹 User ${userId} is upgrading consultation ${data.consultationId} to video`
        );

        // Broadcast upgrade notification to other participants
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("consultation:upgrade-to-video", {
            from: userId,
            consultationId: data.consultationId,
          });

        logger.info(
          `Video upgrade initiated by user ${userId} in consultation ${data.consultationId}`
        );
      } catch (error) {
        console.error("Error handling video upgrade:", error);
        socket.emit("error", { message: "Failed to process video upgrade" });
      }
    });

    // Handle video upgrade request (new flow with acceptance)
    socket.on("consultation:video-upgrade-request", async (data) => {
      try {
        console.log(
          `📹 BACKEND: User ${userId} requesting video upgrade for consultation ${data.consultationId}`
        );
        console.log(`📹 BACKEND: Request data:`, JSON.stringify(data, null, 2));

        // Get sender information - check if user is a guest
        let senderUser, senderName, senderPhoto;
        
        // Try to find as regular user first
        senderUser = await User.findById(userId).select('fullName name profilePhoto');
        
        // If not found, try as guest
        if (!senderUser) {
          senderUser = await Guest.findById(userId).select('name profilePhoto');
        }
        
        senderName = senderUser?.fullName || senderUser?.name || 'User';
        senderPhoto = senderUser?.profilePhoto || null;
        
        console.log(`📹 BACKEND: Sender info: ${senderName} (${userId})`);

        // Check who is in the consultation room
        const room = io.sockets.adapter.rooms.get(`consultation:${data.consultationId}`);
        const participantCount = room ? room.size : 0;
        const roomMembers = room ? Array.from(room) : [];
        
        console.log(`📹 BACKEND: Room info:`, {
          consultationId: data.consultationId,
          participantCount,
          roomMembers,
          currentSocketId: socket.id,
        });

        const broadcastData = {
          from: userId,
          fromName: senderName,
          fromPhoto: senderPhoto,
          consultationId: data.consultationId,
        };
        
        console.log(`📹 BACKEND: Broadcasting to room with data:`, JSON.stringify(broadcastData, null, 2));

        // Broadcast upgrade request to other participants
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("consultation:video-upgrade-request", broadcastData);

        console.log(`✅ BACKEND: Video upgrade request broadcasted successfully`);

        logger.info(
          `Video upgrade request sent by user ${userId} in consultation ${data.consultationId}`
        );
      } catch (error) {
        console.error("❌ BACKEND: Error handling video upgrade request:", error);
        socket.emit("error", { message: "Failed to process video upgrade request" });
      }
    });

    // Handle video upgrade acceptance
    socket.on("consultation:video-upgrade-accepted", async (data) => {
      try {
        console.log(
          `📹 User ${userId} accepted video upgrade for consultation ${data.consultationId}`
        );

        // Broadcast acceptance to other participants
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("consultation:video-upgrade-accepted", {
            from: userId,
            consultationId: data.consultationId,
          });

        logger.info(
          `Video upgrade accepted by user ${userId} in consultation ${data.consultationId}`
        );
      } catch (error) {
        console.error("Error handling video upgrade acceptance:", error);
        socket.emit("error", { message: "Failed to process video upgrade acceptance" });
      }
    });

    // Handle video upgrade rejection
    // An added person left the conference (the call goes on for the others)
    socket.on("consultation:participant-left", async (data) => {
      try {
        const consultationId = data?.consultationId;
        if (!consultationId) return;
        const conferenceCall = require("../utils/conferenceCall");
        socket.leave(`consultation:${consultationId}`);
        const leave = await conferenceCall.handleLeave(consultationId, userId, io);
        if (!leave.handled) {
          // Not tracked as a conference: still tell the others
          socket.to(`consultation:${consultationId}`).emit("participant-left", { userId, consultationId });
        } else if (leave.endWholeCall) {
          await conferenceCall.endWholeCall(consultationId, io, "everyone_left");
        }
      } catch (error) {
        console.error("Error handling participant-left:", error);
      }
    });
    // Video → audio: tell the other participant(s) to switch to the audio screen
    socket.on("consultation:switch-to-audio", (data) => {
      try {
        if (!data?.consultationId) return;
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("consultation:switch-to-audio", { from: userId, consultationId: data.consultationId });
      } catch (error) {
        console.error("Error relaying switch-to-audio:", error);
      }
    });
    socket.on("consultation:video-upgrade-rejected", async (data) => {
      try {
        console.log(
          `📹 User ${userId} rejected video upgrade for consultation ${data.consultationId}`
        );

        // Broadcast rejection to other participants
        socket
          .to(`consultation:${data.consultationId}`)
          .emit("consultation:video-upgrade-rejected", {
            from: userId,
            consultationId: data.consultationId,
          });

        logger.info(
          `Video upgrade rejected by user ${userId} in consultation ${data.consultationId}`
        );
      } catch (error) {
        console.error("Error handling video upgrade rejection:", error);
        socket.emit("error", { message: "Failed to process video upgrade rejection" });
      }
    });

    // Handle video upgrade offer (receiver sends offer with video tracks to initiator)
    socket.on("webrtc:video-upgrade-offer", async (data) => {
      try {
        console.log(
          `�🚨🚨 BACKEND: VIDEO UPGRADE OFFER RECEIVED 🚨🚨🚨`
        );
        console.log(
          `�📹 BACKEND: User ${userId} sending video upgrade offer for consultation ${data.consultationId}`
        );
        console.log(`📹 BACKEND: Socket ID: ${socket.id}`);
        console.log(`📹 BACKEND: Room: consultation:${data.consultationId}`);

        // Forward the offer. Group video (data.to set): only to that person —
        // each connection in a group call is renegotiated separately. 1:1
        // (no `to`): the other participant in the room, as before.
        const upgradeOfferPayload = {
          consultationId: data.consultationId,
          offer: data.offer,
          from: userId,
          ...(data.to ? { to: String(data.to), group: !!data.group } : {}),
        };
        if (data.to) {
          io.to(`user:${data.to}`).emit("webrtc:video-upgrade-offer", upgradeOfferPayload);
        } else {
          socket
            .to(`consultation:${data.consultationId}`)
            .emit("webrtc:video-upgrade-offer", upgradeOfferPayload);
        }

        console.log(`✅ BACKEND: Video upgrade offer forwarded to room: consultation:${data.consultationId}`);

        logger.info(
          `Video upgrade offer sent by user ${userId} in consultation ${data.consultationId}`
        );
      } catch (error) {
        console.error("❌ BACKEND: Error handling video upgrade offer:", error);
        socket.emit("error", { message: "Failed to process video upgrade offer" });
      }
    });

    // Handle video upgrade answer (initiator responds to receiver's offer)
    socket.on("webrtc:video-upgrade-answer", async (data) => {
      try {
        console.log(
          `�🚨🚨 BACKEND: VIDEO UPGRADE ANSWER RECEIVED 🚨🚨🚨`
        );
        console.log(
          `�📹 BACKEND: User ${userId} sending video upgrade answer for consultation ${data.consultationId}`
        );
        console.log(`📹 BACKEND: Socket ID: ${socket.id}`);
        console.log(`📹 BACKEND: Room: consultation:${data.consultationId}`);

        // Forward the answer (targeted for group video, room for 1:1)
        const upgradeAnswerPayload = {
          consultationId: data.consultationId,
          answer: data.answer,
          from: userId,
          ...(data.to ? { to: String(data.to), group: !!data.group } : {}),
        };
        if (data.to) {
          io.to(`user:${data.to}`).emit("webrtc:video-upgrade-answer", upgradeAnswerPayload);
        } else {
          socket
            .to(`consultation:${data.consultationId}`)
            .emit("webrtc:video-upgrade-answer", upgradeAnswerPayload);
        }

        console.log(`✅ BACKEND: Video upgrade answer forwarded successfully`);

        logger.info(
          `Video upgrade answer sent by user ${userId} in consultation ${data.consultationId}`
        );
      } catch (error) {
        console.error("❌ BACKEND: Error handling video upgrade answer:", error);
        socket.emit("error", { message: "Failed to process video upgrade answer" });
      }
    });

    // Handle incoming call notification
    socket.on("consultation:incoming-call", (data) => {
      try {
        const { consultationId, callType, fromName } = data;
        console.log(
          `📞 User ${userId} sending incoming call notification for consultation ${consultationId}`
        );

        // Broadcast incoming call notification to other participants in the consultation room
        socket
          .to(`consultation:${consultationId}`)
          .emit("consultation:incoming-call", {
            consultationId,
            callType: callType || "video",
            from: userId,
            fromName: fromName || "Unknown",
          });

        console.log(
          `✅ Incoming call notification sent to consultation room: ${consultationId}`
        );
        logger.info(
          `Incoming call notification sent by user ${userId} for consultation ${consultationId}`
        );
      } catch (error) {
        console.error("Error handling incoming call notification:", error);
        socket.emit("error", {
          message: "Failed to send incoming call notification",
        });
      }
    });

    // ===== CALL NOTIFICATION EVENTS =====

    // Handle call request (mobile app to provider)
    socket.on("consultation:call-request", async (data) => {
      try {
        const { consultationId, callType, to, fromName, message } = data;

        console.log(`📞 Call request received from ${userId} to ${to}:`, {
          consultationId,
          callType,
          fromName,
          fromUserId: userId,
          isGuestUser: socket.user?.isGuest,
          userType: socket.user?.isGuest ? 'Guest' : 'Regular'
        });

        // Find provider's sockets
        const providerSockets = onlineUsers.get(to);

        console.log(`📞 Looking for provider ${to} sockets:`, {
          providerSockets: providerSockets ? providerSockets.length : 0,
          allOnlineUsers: Array.from(onlineUsers.keys()),
          targetProviderId: to
        });

        // Check if provider is online
        const isProviderOnline = providerSockets && providerSockets.length > 0;

        if (isProviderOnline) {
          // Send call notification to all provider's sockets
          providerSockets.forEach((socketId) => {
            const providerSocket = io.sockets.sockets.get(socketId);
            if (providerSocket) {
              providerSocket.emit("consultation:call-request", {
                consultationId,
                callType,
                from: userId,
                fromName,
                message,
                timestamp: new Date().toISOString(),
              });
            }
          });

          console.log(`✅ Call notification sent to provider ${to}`);

          // 🔔 ALWAYS SEND PUSH NOTIFICATION FOR INCOMING CALLS
          // Even if provider is online, they might have app in background
          console.log(`📱 Sending push notification to provider ${to} (online but may be in background)`);
          try {
            const notificationTemplates = require('../utils/notificationTemplates');
            
            // Determine user type
            let userType = 'user';
            const Guest = require('../models/Guest.model');
            const isGuest = await Guest.findById(to);
            if (isGuest) {
              userType = 'guest';
              console.log(`👤 Provider ${to} is a GUEST`);
            } else {
              console.log(`👤 Provider ${to} is a REGULAR USER`);
            }
            
            console.log(`📤 Sending call notification to ${userType}:`, {
              userId: to,
              title: `Incoming ${callType} call`,
              from: fromName,
              consultationId
            });
            
            // Send incoming call notification
            await notificationTemplates.incomingCall(
              to,
              userType,
              fromName || 'User',
              callType,
              consultationId,
              io
            );
            console.log(`✅ Push notification sent to provider ${to} (online)`);
          } catch (notifError) {
            console.error('❌ Failed to send call push notification:', notifError);
            console.error('❌ Error details:', notifError.stack);
          }

          // CROSS-PLATFORM FIX: Also broadcast to both room types
          // This ensures calls work regardless of which room format is used

          // Send to regular consultation room (mobile app format)
          io.to(`consultation:${consultationId}`).emit(
            "consultation:call-request",
            {
              consultationId,
              callType,
              from: userId,
              fromName,
              message,
              timestamp: new Date().toISOString(),
            }
          );

          // Send to billing room (web app format)
          io.to(`billing:${consultationId}`).emit("consultation:call-request", {
            consultationId,
            callType,
            from: userId,
            fromName,
            message,
            timestamp: new Date().toISOString(),
          });

          console.log(`📡 Call notification broadcasted to both room formats`);

          // Set timeout for call (60 seconds)
          const timeoutId = setTimeout(async () => {
            try {
              // Update consultation status in database
              const Consultation = require("../models/Consultation.model");
              const consultation = await Consultation.findById(consultationId);

              if (consultation && consultation.status === "pending") {
                console.log(
                  `⏰ Auto-rejecting call ${consultationId} - provider didn't answer within 1 minute`
                );

                // Update consultation status to rejected due to timeout
                consultation.status = "rejected";
                consultation.endTime = new Date();
                consultation.endReason = "timeout_no_answer";
                consultation.duration = 0;
                consultation.totalAmount = 0;
                await consultation.save();

                console.log(
                  `✅ Consultation ${consultationId} status updated to 'rejected' due to timeout`
                );
              }
            } catch (dbError) {
              console.error(
                `❌ Error updating consultation status for timeout ${consultationId}:`,
                dbError
              );
            }

            // Send timeout to caller
            socket.emit("consultation:call-timeout", {
              consultationId,
              message: "Provider did not answer the call",
              status: "rejected",
              reason: "timeout_no_answer",
            });

            // Also broadcast timeout to both room formats
            io.to(`consultation:${consultationId}`).emit(
              "consultation:call-timeout",
              {
                consultationId,
                message: "Provider did not answer the call",
                status: "rejected",
                reason: "timeout_no_answer",
                timestamp: new Date().toISOString(),
              }
            );

            io.to(`billing:${consultationId}`).emit(
              "consultation:call-timeout",
              {
                consultationId,
                message: "Provider did not answer the call",
                status: "rejected",
                reason: "timeout_no_answer",
                timestamp: new Date().toISOString(),
              }
            );

            console.log(
              `⏰ Call timeout sent for consultation ${consultationId} - status set to rejected`
            );

            // Remove timeout from map
            callTimeouts.delete(consultationId);
          }, 60000);

          // Store timeout ID for this consultation
          callTimeouts.set(consultationId, timeoutId);
          console.log(`⏰ Call timeout set for consultation ${consultationId}`);
        } else {
          // 🔔 PROVIDER IS OFFLINE - SEND PUSH NOTIFICATION WITH CALL RINGTONE
          console.log(`📱 Provider ${to} is OFFLINE, sending push notification for incoming call`);
          try {
            const notificationTemplates = require('../utils/notificationTemplates');
            
            // Determine user type
            let userType = 'user';
            const Guest = require('../models/Guest.model');
            const isGuest = await Guest.findById(to);
            if (isGuest) {
              userType = 'guest';
              console.log(`👤 Provider ${to} is a GUEST`);
            } else {
              console.log(`👤 Provider ${to} is a REGULAR USER`);
            }
            
            console.log(`📤 Sending call notification to ${userType}:`, {
              userId: to,
              title: `Incoming ${callType} call`,
              from: fromName,
              consultationId
            });
            
            // Send incoming call notification
            await notificationTemplates.incomingCall(
              to,
              userType,
              fromName || 'User',
              callType,
              consultationId,
              io
            );
            console.log(`✅ Push notification sent to offline provider ${to}`);
          } catch (notifError) {
            console.error('❌ Failed to send call push notification:', notifError);
            console.error('❌ Error details:', notifError.stack);
          }
          
          // Set timeout for call (60 seconds) - same as online case
          const timeoutId = setTimeout(async () => {
            try {
              const Consultation = require("../models/Consultation.model");
              const consultation = await Consultation.findById(consultationId);

              if (consultation && consultation.status === "pending") {
                console.log(
                  `⏰ Auto-rejecting call ${consultationId} - provider didn't answer within 1 minute`
                );

                consultation.status = "rejected";
                consultation.endTime = new Date();
                consultation.endReason = "timeout_no_answer";
                consultation.duration = 0;
                consultation.totalAmount = 0;
                await consultation.save();

                console.log(
                  `✅ Consultation ${consultationId} status updated to 'rejected' due to timeout`
                );
              }
            } catch (dbError) {
              console.error(
                `❌ Error updating consultation status for timeout ${consultationId}:`,
                dbError
              );
            }

            socket.emit("consultation:call-timeout", {
              consultationId,
              message: "Provider did not answer the call",
              status: "rejected",
              reason: "timeout_no_answer",
            });

            io.to(`consultation:${consultationId}`).emit(
              "consultation:call-timeout",
              {
                consultationId,
                message: "Provider did not answer the call",
                status: "rejected",
                reason: "timeout_no_answer",
                timestamp: new Date().toISOString(),
              }
            );

            io.to(`billing:${consultationId}`).emit(
              "consultation:call-timeout",
              {
                consultationId,
                message: "Provider did not answer the call",
                status: "rejected",
                reason: "timeout_no_answer",
                timestamp: new Date().toISOString(),
              }
            );

            console.log(
              `⏰ Call timeout sent for consultation ${consultationId} - status set to rejected`
            );

            callTimeouts.delete(consultationId);
          }, 60000);

          callTimeouts.set(consultationId, timeoutId);
          console.log(`⏰ Call timeout set for consultation ${consultationId}`);
        }
      } catch (error) {
        console.error("❌ Error handling call request:", error);
        socket.emit("error", { message: "Failed to send call request" });
      }
    });

    // Handle call acceptance (provider accepts call)
    socket.on("consultation:call-accept", async (data) => {
      try {
        const { consultationId, from } = data;

        console.log(
          `📞 Call accepted by provider ${userId} for consultation ${consultationId}`
        );
        console.log(`📞 Caller ID (from): ${from}`);
        console.log(`📞 Provider ID (userId): ${userId}`);

        // Clear the call timeout since provider accepted
        const timeoutId = callTimeouts.get(consultationId);
        if (timeoutId) {
          clearTimeout(timeoutId);
          callTimeouts.delete(consultationId);
          console.log(
            `⏰ Call timeout cleared for consultation ${consultationId}`
          );
        }

        const acceptanceData = {
          consultationId,
          acceptedBy: userId,
          acceptedByName: socket.data.user?.fullName || socket.user?.fullName || "Provider",
          timestamp: new Date().toISOString(),
        };

        console.log(`📡 Acceptance data:`, acceptanceData);

        // Find caller's sockets and notify directly
        const callerSockets = onlineUsers.get(from);
        console.log(`📞 Caller sockets found:`, callerSockets ? callerSockets.length : 0);
        
        if (callerSockets && callerSockets.length > 0) {
          callerSockets.forEach((socketId) => {
            const callerSocket = io.sockets.sockets.get(socketId);
            if (callerSocket) {
              console.log(`📤 Sending acceptance to caller socket: ${socketId}`);
              callerSocket.emit("consultation:call-accepted", acceptanceData);
            }
          });
          console.log(`✅ Call acceptance notification sent to caller ${from}`);
        } else {
          console.warn(`⚠️ No sockets found for caller ${from} in onlineUsers map`);
        }

        // CRITICAL FIX: Broadcast to both room formats for cross-platform compatibility
        console.log(`📡 Broadcasting to consultation:${consultationId}`);
        io.to(`consultation:${consultationId}`).emit(
          "consultation:call-accepted",
          acceptanceData
        );
        
        console.log(`📡 Broadcasting to billing:${consultationId}`);
        io.to(`billing:${consultationId}`).emit(
          "consultation:call-accepted",
          acceptanceData
        );

        // Also send WebRTC-specific acceptance events
        io.to(`consultation:${consultationId}`).emit(
          "webrtc:call-accepted",
          acceptanceData
        );
        io.to(`billing:${consultationId}`).emit(
          "webrtc:call-accepted",
          acceptanceData
        );

        console.log(
          `📡 Call acceptance broadcasted to both room formats for cross-platform compatibility`
        );
        
        // Log room members for debugging
        const consultationRoom = io.sockets.adapter.rooms.get(`consultation:${consultationId}`);
        const billingRoom = io.sockets.adapter.rooms.get(`billing:${consultationId}`);
        console.log(`📊 Consultation room members:`, consultationRoom ? Array.from(consultationRoom) : 'none');
        console.log(`📊 Billing room members:`, billingRoom ? Array.from(billingRoom) : 'none');
      } catch (error) {
        console.error("Error handling call acceptance:", error);
      }
    });

    // Handle alternative call acceptance event format
    socket.on("consultation:call-accepted", async (data) => {
      // Delegate to the main handler
      socket.emit("consultation:call-accept", data);
    });

    // Handle WebRTC-specific call acceptance
    socket.on("webrtc:call-accepted", async (data) => {
      // Delegate to the main handler
      socket.emit("consultation:call-accept", data);
    });

    // Handle call rejection (provider rejects call)
    socket.on("consultation:call-reject", async (data) => {
      try {
        const { consultationId, from, reason } = data;

        console.log(
          `📞 Call rejected by provider ${userId} for consultation ${consultationId}`
        );

        // Update consultation status to rejected
        const consultation = await Consultation.findById(consultationId);
        if (consultation && consultation.status === "pending") {
          consultation.status = "rejected";
          consultation.endTime = new Date();
          consultation.endReason = "rejected_by_provider";
          consultation.duration = 0;
          consultation.totalAmount = 0;
          await consultation.save();
        }

        // Clear the call timeout since provider rejected (no need to wait anymore)
        const timeoutId = callTimeouts.get(consultationId);
        if (timeoutId) {
          clearTimeout(timeoutId);
          callTimeouts.delete(consultationId);
          console.log(
            `⏰ Call timeout cleared for consultation ${consultationId} (rejected)`
          );
        }

        // Get provider info
        const providerUser = await User.findById(userId).select('fullName name');
        const rejectedByName = providerUser?.fullName || providerUser?.name || 'Provider';

        const rejectionData = {
          consultationId,
          rejectedBy: 'provider',
          rejectedByUserId: userId,
          rejectedByName: rejectedByName,
          reason: reason || "Call declined",
          cancelledBy: 'provider',
          cancelledByUserId: userId,
          cancelledByName: rejectedByName,
          timestamp: new Date(),
        };

        // Find caller's sockets and notify
        const callerSockets = onlineUsers.get(from);

        if (callerSockets && callerSockets.length > 0) {
          // Notify caller that call was rejected
          callerSockets.forEach((socketId) => {
            const callerSocket = io.sockets.sockets.get(socketId);
            if (callerSocket) {
              callerSocket.emit("consultation:call-rejected", rejectionData);
              callerSocket.emit("consultation:cancelled", rejectionData);
            }
          });

          console.log(`✅ Call rejection notification sent to caller ${from}`);
        }

        // Also emit to user rooms for reliability
        io.to(`user:${from}`).emit("consultation:call-rejected", rejectionData);
        io.to(`user:${from}`).emit("consultation:cancelled", rejectionData);
        
        console.log(`✅ BACKEND: Call rejection sent to user:${from}`);
      } catch (error) {
        console.error("Error handling call rejection:", error);
      }
    });

    // ===== END CALL NOTIFICATION EVENTS =====

    // Handle billing room join
    socket.on("billing:join-room", (data) => {
      try {
        const { consultationId } = data;
        console.log(
          `💰 User ${userId} joining billing room: ${consultationId}`
        );

        socket.join(`billing:${consultationId}`);

        socket.emit("billing:joined", {
          consultationId,
          message: "Successfully joined billing room",
        });

        logger.info(`User ${userId} joined billing room: ${consultationId}`);
      } catch (error) {
        console.error("Error joining billing room:", error);
        socket.emit("error", { message: "Failed to join billing room" });
      }
    });

    // Handle billing updates (called from billing controller)
    socket.on("billing:update-request", async (data) => {
      try {
        const { consultationId } = data;
        console.log(
          `💰 Billing update requested for consultation: ${consultationId}`
        );

        // This will be used by the billing controller to request real-time updates
        // The actual billing logic remains in the controller
        socket.emit("billing:update-acknowledged", {
          consultationId,
          timestamp: new Date(),
        });
      } catch (error) {
        console.error("Error handling billing update request:", error);
      }
    });

    // Handle typing indicator
    socket.on("typing:start", (data) => {
      socket
        .to(`consultation:${data.consultationId}`)
        .emit("typing:start", { userId });
    });

    socket.on("typing:stop", (data) => {
      socket
        .to(`consultation:${data.consultationId}`)
        .emit("typing:stop", { userId });
    });

    // Handle provider status change
    socket.on("provider:statusChange", (data) => {
      const { consultationStatus } = data;

      // Broadcast status change to all connected clients
      socket.broadcast.emit("provider:statusChanged", {
        providerId: userId,
        consultationStatus,
        isOnline: consultationStatus !== "offline",
      });

      // Emit user status change for WhatsApp-like message status
      socket.broadcast.emit("user:statusChange", {
        userId,
        isOnline: consultationStatus === "available",
        consultationStatus,
      });
    });

    // Handle user status request - allows clients to query current online status
    socket.on("user:requestStatus", async (data) => {
      try {
        const { userId: requestedUserId } = data;
        console.log(`📡 Status request for user: ${requestedUserId} from ${userId}`);

        // Find the requested user in the database
        const requestedUser = await User.findById(requestedUserId).select(
          "isOnline consultationStatus lastActive"
        );

        if (requestedUser) {
          const isUserOnline = requestedUser.isOnline === true;
          const userConsultationStatus = requestedUser.consultationStatus || "offline";
          
          console.log(`📡 Sending status response:`, {
            userId: requestedUserId,
            isOnline: isUserOnline,
            consultationStatus: userConsultationStatus,
          });

          // Send status response back to the requesting socket
          socket.emit("user:statusResponse", {
            userId: requestedUserId,
            isOnline: isUserOnline,
            consultationStatus: userConsultationStatus,
            lastActive: requestedUser.lastActive,
          });
        } else {
          console.log(`⚠️ User not found: ${requestedUserId}`);
          socket.emit("user:statusResponse", {
            userId: requestedUserId,
            isOnline: false,
            consultationStatus: "offline",
          });
        }
      } catch (error) {
        console.error("❌ Error handling user:requestStatus:", error);
        socket.emit("error", { message: "Failed to get user status" });
      }
    });

    // ===== CHAT SYSTEM EVENTS =====

    // Join chat room
    socket.on("chat:join", async (data) => {
      const { chatId, providerId, userId: targetUserId } = data;
      const roomName = `chat:${chatId}`;

      socket.join(roomName);
      console.log(`👥 User ${userId} joined chat room: ${roomName}`, {
        chatId,
        providerId,
        targetUserId,
        socketId: socket.id,
      });

      // Notify other users in the room
      socket.to(roomName).emit("user:joinedChat", {
        userId,
        userName:
          socket.data.user?.fullName || socket.data.user?.name || "User",
      });
      
      // Send confirmation back to the user who joined
      socket.emit("chat:joined", {
        chatId,
        roomName,
        success: true,
      });
      
      // NOTE: Do NOT auto-mark messages as read on room join.
      // Messages should only be marked as read when the client explicitly
      // sends 'chat:markAsRead' — this ensures unread badges work correctly
      // when the user is not actively viewing the chat.
    });

    // Handle chat message sending
    socket.on("chat:sendMessage", async (data) => {
      try {
        const { chatId, providerId, message } = data;
        const roomName = `chat:${chatId}`;

        // Create message object with proper sender info
        const messageData = {
          _id: `msg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
          chatId,
          sender: userId,
          senderName:
            socket.data.user?.fullName || socket.data.user?.name || "User",
          senderAvatar: socket.data.user?.profilePhoto || null,
          message,
          timestamp: new Date().toISOString(),
          status: "sent",
        };

        console.log(
          `📨 Broadcasting message in room ${roomName}:`,
          messageData
        );

        // Broadcast to all users in the chat room (including sender for confirmation)
        io.to(roomName).emit("chat:message", messageData);

        // Also send to specific users if they're not in the room
        const providerSockets = onlineUsers.get(providerId);
        const userSockets = onlineUsers.get(userId);

        // Notify provider if they're online but not in chat room
        if (providerSockets && userId !== providerId) {
          providerSockets.forEach((socketId) => {
            const providerSocket = io.sockets.sockets.get(socketId);
            if (providerSocket && !providerSocket.rooms.has(roomName)) {
              providerSocket.emit("chat:newMessage", messageData);
            }
          });
        }

        // Notify user if they have multiple sessions
        if (userSockets) {
          userSockets.forEach((socketId) => {
            const userSocket = io.sockets.sockets.get(socketId);
            if (
              userSocket &&
              userSocket.id !== socket.id &&
              !userSocket.rooms.has(roomName)
            ) {
              userSocket.emit("chat:newMessage", messageData);
            }
          });
        }

        console.log(
          `✅ Chat message sent in room ${roomName} by user ${userId}`
        );
      } catch (error) {
        console.error("Error handling chat message:", error);
        socket.emit("chat:error", { message: "Failed to send message" });
      }
    });

    // Handle typing indicators for chat
    socket.on("chat:typing", (data) => {
      const { chatId, isTyping } = data;
      const roomName = `chat:${chatId}`;

      console.log(`⌨️ BACKEND: User ${userId} typing status: ${isTyping} in room ${roomName}`);

      // Broadcast typing status to other users in the room (not to sender)
      socket.to(roomName).emit("chat:typing", {
        userId,
        isTyping,
        userName:
          socket.data.user?.fullName || socket.data.user?.name || "User",
      });
      
      console.log(`✅ BACKEND: Typing indicator broadcasted to room ${roomName}`);
    });

    // Handle marking messages as read
    socket.on("chat:markAsRead", async (data) => {
      try {
        const { messageId, chatId, messageIds } = data;
        const roomName = `chat:${chatId}`;

        console.log(`📖 BACKEND: User ${userId} marking messages as read in ${roomName}`, {
          messageId,
          messageIds,
        });

        // Update message status in database
        const ChatMessage = require('../models/ChatMessage');
        
        if (messageIds && messageIds.length > 0) {
          // Multiple messages
          await ChatMessage.updateMany(
            { _id: { $in: messageIds }, sender: { $ne: userId } },
            { status: 'read', readAt: new Date() }
          );
          
          // Broadcast read status to other users in the room
          socket.to(roomName).emit("chat:messagesRead", {
            messageIds,
            readBy: userId,
            readByName:
              socket.data.user?.fullName || socket.data.user?.name || "User",
          });
          
          // Also emit individual status updates for each message
          messageIds.forEach((msgId) => {
            socket.to(roomName).emit("consultation:messageStatus", {
              messageId: msgId,
              status: "read",
            });
          });
          
          console.log(`✅ BACKEND: ${messageIds.length} messages marked as read`);
        } else if (messageId) {
          // Single message
          await ChatMessage.findByIdAndUpdate(messageId, {
            status: 'read',
            readAt: new Date(),
          });
          
          socket.to(roomName).emit("consultation:messageStatus", {
            messageId,
            status: "read",
          });
          
          console.log(`✅ BACKEND: Message ${messageId} marked as read`);
        }
      } catch (error) {
        console.error('❌ BACKEND: Error marking messages as read:', error);
      }
    });

    // Join provider room for notifications
    socket.on("provider:join", (data) => {
      if (socket.data.user?.isServiceProvider) {
        const providerRoom = `provider:${userId}`;
        socket.join(providerRoom);
        console.log(`Provider ${userId} joined provider room: ${providerRoom}`);
      }
    });

    // Leave chat room
    socket.on("chat:leave", (data) => {
      const { chatId } = data;
      const roomName = `chat:${chatId}`;

      socket.leave(roomName);
      console.log(`User ${userId} left chat room: ${roomName}`);

      // Notify other participants that user left
      socket.to(roomName).emit("chat:userLeft", {
        userId,
        userName:
          socket.data.user?.fullName || socket.data.user?.name || "User",
      });
    });

    // ===== END CHAT SYSTEM EVENTS =====

    // ===== ACTIVE CHAT ROOM TRACKING =====
    // Track when user enters a specific chat screen (actively viewing)
    socket.on("consultation:room-focus", (data) => {
      const { consultationId } = data;
      
      // Mark user as actively viewing this consultation
      activeChatRooms.set(userId, consultationId);
      
      console.log(`👁️ User ${userId} is now ACTIVELY VIEWING consultation ${consultationId}`);
      console.log(`📊 Active chat rooms:`, Array.from(activeChatRooms.entries()));
    });

    // Track when user exits a specific chat screen (no longer viewing)
    socket.on("consultation:room-blur", (data) => {
      const { consultationId } = data;
      
      // Remove user from active chat room tracking
      const currentActiveRoom = activeChatRooms.get(userId);
      
      if (currentActiveRoom === consultationId) {
        activeChatRooms.delete(userId);
        console.log(`👁️ User ${userId} is NO LONGER viewing consultation ${consultationId}`);
      } else {
        console.log(`⚠️ User ${userId} blur event for ${consultationId} but was viewing ${currentActiveRoom}`);
      }
      
      console.log(`📊 Active chat rooms:`, Array.from(activeChatRooms.entries()));
    });
    // ===== END ACTIVE CHAT ROOM TRACKING =====

    // ===== SUPPORT CHAT ROOM HANDLERS =====
    // Allow any socket (guest or authenticated) to join a support chat room
    socket.on("join_support_chat", ({ chatId }) => {
      if (!chatId) return;
      socket.join(`support:${chatId}`);
      console.log(`💬 Socket ${socket.id} joined support room: support:${chatId}`);
    });

    // Admin joins the global support room to receive new message notifications
    socket.on("admin_join_support", () => {
      if (socket.data.user?.role === 'admin' || socket.data.user?.isAdmin) {
        socket.join('admin_support');
        console.log(`🛡️ Admin ${socket.data.userId} joined admin_support room`);
      }
    });

    // Admin joins notification room
    socket.on("join:admin_room", () => {
      if (socket.data.user?.role === 'admin' || socket.data.user?.isAdmin) {
        socket.join('admin_room');
        console.log(`🔔 Admin ${socket.data.userId} joined admin_room for notifications`);
      }
    });
    // ===== END SUPPORT CHAT ROOM HANDLERS =====

    // ===== LIVE STREAM SOCKET HANDLERS =====
    socket.on('live-stream:join', (data) => liveStreamHandlers.joinLiveStreamRoom(socket, data));
    socket.on('live-stream:leave', (data) => liveStreamHandlers.leaveLiveStreamRoom(socket, data));
    socket.on('live-stream:message', (data) => liveStreamHandlers.sendLiveStreamMessage(socket, data));
    socket.on('live-stream:reaction', (data) => liveStreamHandlers.sendLiveStreamReaction(socket, data));
    // Forward WebRTC signaling for live-stream rooms when present
    // (the consultation handlers above skip anything that belongs to a live stream)
    socket.on('webrtc:offer', (data, callback) => liveStreamHandlers.handleWebRTCOffer(socket, data, callback));
    socket.on('webrtc:answer', (data) => liveStreamHandlers.handleWebRTCAnswer(socket, data));
    socket.on('webrtc:ice-candidate', (data) => liveStreamHandlers.handleWebRTCIceCandidate(socket, data));
    socket.on('webrtc:ready-to-receive', (data) => liveStreamHandlers.handleReadyToReceive(socket, data));
    // ===== END LIVE STREAM SOCKET HANDLERS =====

    // Handle disconnect
    // A phone that drops off (app closed, network lost) leaves its live rooms
    // without a 'leave' — recount those lives once it is gone.
    socket.on("disconnecting", () => {
      const liveIds = [...socket.rooms]
        .filter((r) => typeof r === "string" && r.startsWith("live-stream:"))
        .map((r) => r.slice("live-stream:".length));
      if (liveIds.length === 0) return;
      setImmediate(async () => {
        const { LiveStream } = require("../models");
        for (const id of liveIds) {
          try {
            const ls = await LiveStream.findById(id).select("streamer").lean();
            if (ls) liveStreamHandlers.broadcastViewerCount(id, String(ls.streamer));
          } catch (e) {
            console.error("viewer recount on disconnect failed:", e.message);
          }
        }
      });
    });
    socket.on("disconnect", () => {
      logger.info(`User disconnected: ${userId}`);

      // Remove socket from user's socket list
      const userSockets = onlineUsers.get(userId);
      if (userSockets) {
        const index = userSockets.indexOf(socket.id);
        if (index > -1) {
          userSockets.splice(index, 1);
        }

        // If no more sockets for this user, set a debounced offline timeout
        if (userSockets.length === 0) {
          onlineUsers.delete(userId);
          
          // Clean up active chat room tracking
          if (activeChatRooms.has(userId)) {
            const activeRoom = activeChatRooms.get(userId);
            activeChatRooms.delete(userId);
            console.log(`🧹 Cleaned up active chat room tracking for user ${userId} (was viewing ${activeRoom})`);
          }

          // Set a 3-second delay before marking user as offline
          // This prevents rapid online/offline flashing due to brief disconnections
          const offlineTimeout = setTimeout(() => {
            console.log(`⏰ Marking user ${userId} as offline after timeout`);

            // Double-check user is still offline (not reconnected)
            if (!onlineUsers.has(userId)) {
              if (!socket.data.user?.isGuest) {
                User.findByIdAndUpdate(userId, {
                  isOnline: false,
                  lastActive: new Date(),
                }).exec();
              }

              // Emit offline status to all clients
              io.emit("user:offline", { userId });
              console.log(`📡 Emitted user:offline for user ${userId}`);
            }

            // Clean up timeout
            offlineTimeouts.delete(userId);
          }, 3000); // 3 second delay

          offlineTimeouts.set(userId, offlineTimeout);
          console.log(`⏱️ Set offline timeout for user ${userId} (3 seconds)`);
        }
      }
    });
  });
};

const getOnlineUsers = () => {
  return Array.from(onlineUsers.keys());
};

const isUserOnline = (userId) => {
  return onlineUsers.has(userId);
};

module.exports = {
  initializeSocket,
  getOnlineUsers,
  isUserOnline,
};
