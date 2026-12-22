import Message from '../models/Message.js';
import Conversation from '../models/Conversation.js';
import CallLog from '../models/CallLog.js';
import User from '../models/User.js';
import { handleInChatAiTrigger } from '../routers/aiRoutes.js';
import { sendPushNotificationToUser } from '../routers/pushRoutes.js';

// Memory store tracks every active socket for a user across their devices.
const onlineUsers = new Map();
// Memory store for active audio huddles: conversationId -> Map(userId -> { user, socketId, isMuted, isSpeaking })
const activeHuddles = new Map();
// Memory store for active group calls: conversationId -> { callSessionId, callerId, callerInfo, callType, groupName, groupAvatarUrl, startedAt, participants: Map(userId -> { userId, socketId, user, isVideoOff, isMuted }) }
const activeGroupCalls = new Map();
// Memory store for collaborative whiteboard: conversationId -> { elements: [], bgColor: '#080C16' }
const whiteboardRooms = new Map();
// Memory store for technical interviews: conversationId -> roomState
const interviewRooms = new Map();

const getGroupCallSummary = () => {
    const summary = {};
    activeGroupCalls.forEach((callData, convId) => {
        if (callData.participants && callData.participants.size > 0) {
            summary[convId] = {
                conversationId: convId,
                callSessionId: callData.callSessionId,
                callType: callData.callType,
                callerInfo: callData.callerInfo,
                groupName: callData.groupName,
                groupAvatarUrl: callData.groupAvatarUrl,
                participantCount: callData.participants.size,
                startedAt: callData.startedAt,
                participants: Array.from(callData.participants.values()).map(p => ({
                    userId: p.userId,
                    name: p.user?.displayName || p.user?.name || 'Member',
                    avatarUrl: p.user?.avatarUrl || '',
                    socketId: p.socketId
                }))
            };
        }
    });
    return summary;
};

const getHuddleSummary = () => {
    const summary = {};
    activeHuddles.forEach((membersMap, convId) => {
        if (membersMap.size > 0) {
            summary[convId] = Array.from(membersMap.values()).map(m => ({
                id: String(m.user?._id || m.user?.id),
                name: m.user?.displayName || m.user?.name || 'Developer',
                avatar: m.user?.avatarUrl || m.user?.avatar || '',
                isMuted: m.isMuted,
                isSpeaking: m.isSpeaking,
                socketId: m.socketId
            }));
        }
    });
    return summary;
};

const getUserRoom = (userId) => `user:${String(userId)}`;

const getNextMessageSequence = async (conversationId) => {
    const conversation = await Conversation.findByIdAndUpdate(
        conversationId,
        { $inc: { messageSequence: 1 } },
        { new: true, projection: { messageSequence: 1 } }
    );

    if (!conversation) {
        throw new Error(`Conversation not found: ${conversationId}`);
    }

    return conversation.messageSequence;
};

export const setupSocket = (io) => {
    io.on('connection', (socket) => {
        console.log(`Client connected: ${socket.id}`);

        // 1. Track User Coming Online
        socket.on('user_connected', async (userId) => {
            const normalizedUserId = String(userId);
            const userSockets = onlineUsers.get(normalizedUserId) || new Set();
            userSockets.add(socket.id);
            onlineUsers.set(normalizedUserId, userSockets);
            socket.data.userId = normalizedUserId;
            socket.join(getUserRoom(normalizedUserId));
            // Broadcast the array of active User IDs to all connected clients
            io.emit('presence_update', Array.from(onlineUsers.keys()));
            socket.emit('group_calls:presence_updated', getGroupCallSummary());
            socket.emit('huddle:presence_updated', getHuddleSummary());

            // Auto-mark undelivered messages in conversations for this user as delivered
            try {
                if (mongoose.Types.ObjectId.isValid(normalizedUserId)) {
                    const userObjId = new mongoose.Types.ObjectId(normalizedUserId);
                    const userConvs = await Conversation.find({ participants: userObjId }).select('_id');
                    const convIds = userConvs.map(c => c._id);
                    if (convIds.length > 0) {
                        const undeliveredMessages = await Message.find({
                            conversationId: { $in: convIds },
                            sender: { $ne: userObjId },
                            deliveredTo: { $ne: userObjId }
                        }).select('_id conversationId');

                        if (undeliveredMessages.length > 0) {
                            const undeliveredIds = undeliveredMessages.map(m => m._id);
                            await Message.updateMany(
                                { _id: { $in: undeliveredIds } },
                                { $addToSet: { deliveredTo: userObjId } }
                            );

                            const byConv = {};
                            undeliveredMessages.forEach(m => {
                                const cId = String(m.conversationId);
                                if (!byConv[cId]) byConv[cId] = [];
                                byConv[cId].push(String(m._id));
                            });

                            for (const [cId, ids] of Object.entries(byConv)) {
                                io.to(cId).emit('messages_status_updated', { messageIds: ids, status: 'delivered', userId: normalizedUserId });
                                const cDoc = await Conversation.findById(cId).select('participants');
                                if (cDoc?.participants) {
                                    cDoc.participants.forEach(pId => {
                                        io.to(getUserRoom(pId)).emit('messages_status_updated', { messageIds: ids, status: 'delivered', userId: normalizedUserId });
                                    });
                                }
                            }
                        }
                    }
                }
            } catch (deliveryErr) {
                console.error('Error auto-marking delivered on user connect:', deliveryErr);
            }
        });

        // 2. Room Joining
        socket.on('join_room', (conversationId) => {
            socket.join(conversationId);
        });

        // 3. Message Handling
        socket.on('send_message', async (messageData, acknowledge) => {
            try {
                const conv = await Conversation.findById(messageData.conversationId);
                if (!conv) {
                    if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Conversation not found' });
                    return;
                }

                // If direct message, check if either user blocked the other
                if (conv.type === 'direct' && conv.participants && conv.participants.length === 2) {
                    const recipientId = conv.participants.find(p => p.toString() !== String(messageData.senderId));
                    if (recipientId) {
                        const [senderUser, recipientUser] = await Promise.all([
                            User.findById(messageData.senderId).select('blockedUsers'),
                            User.findById(recipientId).select('blockedUsers')
                        ]);

                        if (recipientUser?.blockedUsers?.some(id => id.toString() === String(messageData.senderId))) {
                            if (typeof acknowledge === 'function') {
                                acknowledge({ ok: false, error: 'You cannot send messages to this contact because you are blocked.' });
                            }
                            return;
                        }

                        if (senderUser?.blockedUsers?.some(id => id.toString() === String(recipientId))) {
                            if (typeof acknowledge === 'function') {
                                acknowledge({ ok: false, error: 'You have blocked this contact. Unblock them to send messages.' });
                            }
                            return;
                        }
                    }
                }

                // In channels or admin-only groups (WhatsApp model), only admins/creator can send messages
                const isChannelConv = conv.groupType === 'channel' || conv.groupType === 'community';
                if (isChannelConv || conv.onlyAdminsCanMessage) {
                    const senderStr = String(messageData.senderId);
                    const isAdmin = (Array.isArray(conv.admins) && conv.admins.some(a => String(a._id || a) === senderStr)) ||
                        (Array.isArray(conv.participants) && conv.participants.length > 0 && String(conv.participants[0]?._id || conv.participants[0]) === senderStr);
                    if (!isAdmin) {
                        if (typeof acknowledge === 'function') {
                            acknowledge({
                                ok: false,
                                error: isChannelConv
                                    ? 'Only channel admins can post updates.'
                                    : 'Only group admins can send messages in this group.'
                            });
                        }
                        return;
                    }
                }

                const sequence = await getNextMessageSequence(messageData.conversationId);
                const newMessage = new Message({
                    conversationId: messageData.conversationId,
                    sender: messageData.senderId,
                    clientMessageId: messageData.clientMessageId || '',
                    content: messageData.content,
                    caption: messageData.caption || '',
                    attachmentName: messageData.attachmentName || '',
                    attachmentType: messageData.attachmentType || '',
                    isCodeSnippet: messageData.isCodeSnippet,
                    language: messageData.language,
                    replyTo: messageData.replyTo,
                    sequence
                });
                
                await newMessage.save();
                await newMessage.populate([
                    { path: 'sender', select: 'displayName avatarUrl username' },
                    { path: 'replyTo', select: 'content sender isCodeSnippet caption isDeletedForEveryone', populate: { path: 'sender', select: 'displayName username' } }
                ]);
                
                // If conversation was hidden (deletedFor), restore it for the sender so they see it again
                const updatedConv = await Conversation.findByIdAndUpdate(messageData.conversationId, {
                    lastMessage: newMessage._id,
                    updatedAt: new Date(),
                    $pull: { deletedFor: messageData.senderId }
                }, { new: true });

                const messageToEmit = newMessage.toObject();
                if (messageData.clientMessageId) messageToEmit.clientMessageId = messageData.clientMessageId;

                // Deduplicated multi-room broadcast: Socket.IO chains .to() so each client socket receives event once
                let broadcast = io.to(messageData.conversationId);
                if (updatedConv?.participants) {
                    updatedConv.participants.forEach(pId => {
                        broadcast = broadcast.to(getUserRoom(pId));
                    });
                }
                broadcast.emit('receive_message', messageToEmit);

                if (typeof acknowledge === 'function') acknowledge({ ok: true, message: messageToEmit });

                // Send Web Push notification to offline participants
                if (updatedConv?.participants) {
                    const senderName = newMessage.sender?.displayName || newMessage.sender?.username || 'Someone';
                    const snippetText = newMessage.isCodeSnippet ? '[Code Snippet]' : (newMessage.caption || (typeof newMessage.content === 'string' ? newMessage.content.slice(0, 100) : 'New message'));
                    updatedConv.participants.forEach(pId => {
                        const pidStr = String(pId);
                        if (pidStr !== String(messageData.senderId)) {
                            const userSockets = onlineUsers.get(pidStr);
                            if (!userSockets || userSockets.size === 0) {
                                sendPushNotificationToUser(pId, {
                                    title: updatedConv.type === 'group' ? `${senderName} in #${updatedConv.name || 'group'}` : senderName,
                                    body: snippetText,
                                    icon: newMessage.sender?.avatarUrl || '/favicon.ico',
                                    conversationId: messageData.conversationId
                                });
                            }
                        }
                    });
                }

                // In-Chat AI Assistant (@devsup-ai or @ai trigger)
                handleInChatAiTrigger({ message: newMessage, conversationId: messageData.conversationId, io }).catch(aiErr => {
                    console.error('DevSup AI in-chat response failed:', aiErr);
                });
            } catch (error) {
                console.error('Error handling socket message:', error);
                if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Message could not be sent' });
            }
        });

        socket.on('edit_message', async ({ messageId, newContent, conversationId }) => {
            try {
                const updatedMsg = await Message.findByIdAndUpdate(
                    messageId, 
                    { content: newContent, isEdited: true },
                    { new: true }
                ).populate('sender', 'displayName avatarUrl username');

                if (updatedMsg) {
                    io.to(conversationId).emit('message_edited', updatedMsg);
                    const conv = await Conversation.findById(conversationId);
                    if (conv?.participants) {
                        conv.participants.forEach(pId => {
                            io.to(getUserRoom(pId)).emit('message_edited', updatedMsg);
                        });
                    }
                }
            } catch (error) {
                console.error('Error editing message:', error);
            }
        });

        socket.on('delete_message_for_everyone', async ({ messageIds, conversationId }, acknowledge) => {
            try {
                if (!Array.isArray(messageIds) || messageIds.length === 0 || !conversationId) {
                    if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'No messages were selected' });
                    return;
                }

                const senderId = socket.data.userId;
                if (!senderId) {
                    if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'You must be connected to delete messages' });
                    return;
                }

                const conversation = await Conversation.findOne({ _id: conversationId, participants: senderId });
                if (!conversation) {
                    if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Conversation not found' });
                    return;
                }

                const normalizedIds = [...new Set(messageIds.map(String))];
                const ownedMessages = await Message.find({
                    _id: { $in: normalizedIds },
                    conversationId,
                    sender: senderId,
                    isDeletedForEveryone: { $ne: true }
                }).select('_id');

                if (ownedMessages.length !== normalizedIds.length) {
                    if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'You can only delete your own messages for everyone' });
                    return;
                }

                const deletedIds = ownedMessages.map(message => String(message._id));
                const deletionEvent = {
                    messageIds: deletedIds,
                    conversationId: String(conversationId),
                    senderId: String(senderId)
                };

                // Emit immediately for zero-latency UI update across all clients
                io.to(conversationId).emit('messages_deleted_for_everyone', deletionEvent);
                conversation.participants.forEach(pId => {
                    io.to(getUserRoom(pId)).emit('messages_deleted_for_everyone', deletionEvent);
                });
                if (typeof acknowledge === 'function') acknowledge({ ok: true, deletedIds });

                // Perform heavy DB operations in the background
                await Message.updateMany(
                    { _id: { $in: deletedIds }, conversationId, sender: senderId },
                    {
                        $set: {
                            content: '',
                            caption: '',
                            attachmentName: '',
                            attachmentType: '',
                            isCodeSnippet: false,
                            isEdited: false,
                            isDeletedForEveryone: true
                        },
                        $unset: { replyTo: 1 }
                    }
                );
            } catch (error) {
                console.error('Error deleting messages for everyone:', error);
                if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Message deletion failed' });
            }
        });

        socket.on('delete_message_for_me', async ({ messageIds, conversationId, userId }, acknowledge) => {
            try {
                if (!Array.isArray(messageIds) || messageIds.length === 0 || !conversationId || !userId) {
                    if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'No messages were selected' });
                    return;
                }

                const normalizedIds = messageIds.map(String);
                
                // Optimistically acknowledge and emit back to this socket to update their local state immediately
                if (typeof acknowledge === 'function') acknowledge({ ok: true, deletedIds: normalizedIds });
                socket.emit('messages_deleted_for_me', normalizedIds);

                // Perform heavy DB operations in the background
                await Message.updateMany(
                    { _id: { $in: normalizedIds }, conversationId },
                    { $addToSet: { deletedFor: userId } }
                );
            } catch (error) {
                console.error('Error deleting messages for me:', error);
                if (typeof acknowledge === 'function') acknowledge({ ok: false, error: 'Message deletion failed' });
            }
        });

        socket.on('mark_messages_delivered', async ({ conversationId, userId, messageIds }) => {
            try {
                if (!messageIds || messageIds.length === 0) return;
                const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
                const validMsgIds = messageIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
                if (validMsgIds.length === 0) return;

                await Message.updateMany(
                    { _id: { $in: validMsgIds } },
                    { $addToSet: { deliveredTo: userObjId } }
                );

                const cIdStr = String(conversationId);
                const stringMsgIds = validMsgIds.map(String);
                const stringUserId = String(userId);

                io.to(cIdStr).emit('messages_status_updated', { messageIds: stringMsgIds, status: 'delivered', userId: stringUserId });
                const conv = await Conversation.findById(conversationId);
                if (conv?.participants) {
                    conv.participants.forEach(pId => {
                        io.to(getUserRoom(pId)).emit('messages_status_updated', { messageIds: stringMsgIds, status: 'delivered', userId: stringUserId });
                    });
                }
            } catch (error) {
                console.error('Error marking delivered:', error);
            }
        });

        socket.on('mark_messages_read', async ({ conversationId, userId, messageIds }) => {
            try {
                if (!messageIds || messageIds.length === 0) return;
                const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
                const validMsgIds = messageIds.filter(id => mongoose.Types.ObjectId.isValid(id)).map(id => new mongoose.Types.ObjectId(id));
                if (validMsgIds.length === 0) return;

                await Message.updateMany(
                    { _id: { $in: validMsgIds } },
                    { $addToSet: { readBy: userObjId, deliveredTo: userObjId } }
                );

                const cIdStr = String(conversationId);
                const stringMsgIds = validMsgIds.map(String);
                const stringUserId = String(userId);

                io.to(cIdStr).emit('messages_status_updated', { messageIds: stringMsgIds, status: 'read', userId: stringUserId });
                const conv = await Conversation.findById(conversationId);
                if (conv?.participants) {
                    conv.participants.forEach(pId => {
                        io.to(getUserRoom(pId)).emit('messages_status_updated', { messageIds: stringMsgIds, status: 'read', userId: stringUserId });
                    });
                }
            } catch (error) {
                console.error('Error marking read:', error);
            }
        });

        socket.on('delete_conversation', async ({ conversationId, userId }) => {
            try {
                const convo = await Conversation.findById(conversationId);
                if (!convo) return;
                
                // Add user to deletedFor array of the conversation
                await Conversation.findByIdAndUpdate(
                    conversationId,
                    { $addToSet: { deletedFor: userId } }
                );

                // Also delete all existing messages for this user in this conversation so they don't see them if the chat comes back
                await Message.updateMany(
                    { conversationId },
                    { $addToSet: { deletedFor: userId } }
                );

                // Notify ONLY this user so they can update their sidebar
                io.to(getUserRoom(userId)).emit('conversation_deleted', conversationId);
            } catch (error) {
                console.error('Error deleting conversation:', error);
            }
        });

        socket.on('leave_conversation', async ({ conversationId, userId }) => {
            try {
                const convo = await Conversation.findById(conversationId);
                if (!convo || convo.type !== 'group') return;

                // Remove the user from participants and admins
                convo.participants = convo.participants.filter(p => p.toString() !== userId);
                convo.admins = convo.admins.filter(a => a.toString() !== userId);
                await convo.save();

                // Tell the leaving user to remove the conversation from their sidebar
                io.to(getUserRoom(userId)).emit('conversation_deleted', conversationId);

                // Notify remaining participants that the member list changed
                convo.participants.forEach(p => {
                    io.to(getUserRoom(p)).emit('member_left', { conversationId, userId });
                });
            } catch (error) {
                console.error('Error leaving conversation:', error);
            }
        });

        // Toggle message reaction via socket
        socket.on('react_message', async ({ messageId, emoji, userId }) => {
            try {
                if (!messageId || !emoji || !userId) return;
                const message = await Message.findById(messageId);
                if (!message) return;

                if (!Array.isArray(message.reactions)) {
                    message.reactions = [];
                }

                const userIdStr = String(userId);
                let existingReaction = message.reactions.find(r => r.emoji === emoji);

                if (existingReaction) {
                    const userIndex = existingReaction.users.findIndex(u => String(u) === userIdStr);
                    if (userIndex > -1) {
                        existingReaction.users.splice(userIndex, 1);
                        if (existingReaction.users.length === 0) {
                            message.reactions = message.reactions.filter(r => r.emoji !== emoji);
                        }
                    } else {
                        existingReaction.users.push(userId);
                    }
                } else {
                    message.reactions.push({
                        emoji,
                        users: [userId]
                    });
                }

                await message.save();

                const populated = await Message.findById(messageId)
                    .populate('reactions.users', 'displayName avatarUrl username');

                io.to(String(message.conversationId)).emit('message_reaction_updated', {
                    messageId: message._id,
                    conversationId: message.conversationId,
                    reactions: populated.reactions
                });
            } catch (error) {
                console.error('Error handling socket react_message:', error);
            }
        });

        // 4. Collaborative Whiteboard & Architecture Canvas Handling
        socket.on('whiteboard:init', ({ conversationId }, callback) => {
            if (!conversationId) return;
            const roomData = whiteboardRooms.get(String(conversationId)) || { elements: [], bgColor: '#080C16' };
            if (typeof callback === 'function') {
                callback(roomData);
            }
        });

        socket.on('whiteboard_draw', (drawData) => {
            if (!drawData?.conversationId) return;
            const convId = String(drawData.conversationId);

            // Cache elements or bgColor changes in room memory
            if (drawData.action === 'sync_elements' && Array.isArray(drawData.elements)) {
                const current = whiteboardRooms.get(convId) || { elements: [], bgColor: '#080C16' };
                current.elements = drawData.elements;
                whiteboardRooms.set(convId, current);
            } else if (drawData.action === 'bg_color' && drawData.bgColor) {
                const current = whiteboardRooms.get(convId) || { elements: [], bgColor: '#080C16' };
                current.bgColor = drawData.bgColor;
                whiteboardRooms.set(convId, current);
            }

            socket.to(convId).emit('whiteboard_draw', drawData);
        });

        socket.on('whiteboard:cursor', ({ conversationId, x, y, user }) => {
            if (!conversationId) return;
            socket.to(String(conversationId)).emit('whiteboard:cursor_update', {
                x,
                y,
                user,
                socketId: socket.id
            });
        });

        // 5. WebRTC Signaling
        socket.on('call_user', async ({ userToCall, signalData, from, callerInfo, callType, conversationId, callSessionId }, acknowledge) => {
            try {
                const [callerUser, calleeUser] = await Promise.all([
                    User.findById(from).select('blockedUsers'),
                    User.findById(userToCall).select('blockedUsers')
                ]);

                if (calleeUser?.blockedUsers?.some(id => id.toString() === String(from))) {
                    acknowledge?.({ ok: false, error: 'Call failed. You are blocked by this user.' });
                    return;
                }
                if (callerUser?.blockedUsers?.some(id => id.toString() === String(userToCall))) {
                    acknowledge?.({ ok: false, error: 'Call failed. You have blocked this user.' });
                    return;
                }
            } catch (err) {
                console.error('Error checking block status for call:', err);
            }

            const callPayload = {
                signal: signalData,
                from: String(from),
                callerInfo,
                callType: (callType === 'video') ? 'video' : 'audio',
                conversationId: conversationId || undefined,
                callSessionId: callSessionId || undefined
            };

            // Retry delivering the call for up to 10 seconds to handle Render cold-start
            // reconnect races where the callee's socket re-joins their room slightly late.
            const MAX_WAIT_MS = 10000;
            const RETRY_INTERVAL_MS = 500;
            let elapsed = 0;

            const tryDeliver = async () => {
                const targetSockets = await io.in(getUserRoom(userToCall)).allSockets();
                if (targetSockets.size > 0) {
                    io.to(getUserRoom(userToCall)).emit('call_user', callPayload);
                    acknowledge?.({ ok: true });
                    return;
                }
                if (elapsed >= MAX_WAIT_MS) {
                    acknowledge?.({ ok: false, error: 'The person is not connected.' });
                    return;
                }
                elapsed += RETRY_INTERVAL_MS;
                setTimeout(tryDeliver, RETRY_INTERVAL_MS);
            };

            await tryDeliver();
        });

        socket.on('answer_call', async ({ to, signal }, acknowledge) => {
            const callerRoom = getUserRoom(to);
            const callerSockets = await io.in(callerRoom).allSockets();
            if (callerSockets.size === 0) {
                acknowledge?.({ ok: false, error: 'The caller is no longer connected.' });
                return;
            }
            io.to(callerRoom).emit('call_accepted', signal);
            acknowledge?.({ ok: true });
        });

        socket.on('webrtc_ice_candidate', ({ to, candidate }) => {
            io.to(getUserRoom(to)).emit('webrtc_ice_candidate', candidate);
        });

        socket.on('end_call', ({ to, conversationId }) => {
            if (to) io.to(getUserRoom(to)).emit('call_ended');
            if (conversationId) socket.to(conversationId).emit('call_ended');
        });

        socket.on('reject_call', ({ to, conversationId }) => {
            if (to) io.to(getUserRoom(to)).emit('call_rejected');
            if (conversationId) socket.to(conversationId).emit('call_rejected');
        });

        socket.on('log_call', async ({ callerId, receiverId, conversationId, type, status, callSessionId, duration }) => {
            try {
                // Normalize type: both 'audio' and 'voice' map to 'audio', ensuring both voice and video calls log reliably
                const normalizedType = (type === 'video') ? 'video' : 'audio';
                const normalizedStatus = ['completed', 'missed', 'rejected'].includes(status) ? status : 'completed';

                let convId = conversationId;
                let targetReceiverId = receiverId;

                // If receiverId is missing but we have conversationId, resolve receiver from conversation
                if (!targetReceiverId && convId) {
                    const convDoc = await Conversation.findById(convId);
                    if (convDoc && convDoc.participants && convDoc.type === 'direct') {
                        const otherP = convDoc.participants.find(p => String(p._id || p) !== String(callerId));
                        if (otherP) {
                            targetReceiverId = String(otherP._id || otherP);
                        }
                    }
                }

                // If convId is missing but we have callerId and targetReceiverId, resolve direct conversation
                if (!convId && callerId && targetReceiverId) {
                    const directConv = await Conversation.findOne({
                        type: 'direct',
                        participants: { $all: [callerId, targetReceiverId] }
                    });
                    if (directConv) {
                        convId = String(directConv._id);
                    }
                }

                // Deduplicate: Check if this call was already logged (via callSessionId or within last 30 seconds)
                let existingLog = null;
                if (callSessionId) {
                    existingLog = await CallLog.findOne({ callSessionId });
                }
                const recentThreshold = new Date(Date.now() - 30000);
                if (!existingLog && convId) {
                    existingLog = await CallLog.findOne({
                        conversation: convId,
                        createdAt: { $gte: recentThreshold }
                    });
                }
                if (!existingLog && callerId && targetReceiverId) {
                    existingLog = await CallLog.findOne({
                        $or: [
                            { caller: callerId, receiver: targetReceiverId },
                            { caller: targetReceiverId, receiver: callerId }
                        ],
                        createdAt: { $gte: recentThreshold }
                    });
                }

                if (existingLog) {
                    // Update existing log without creating a duplicate
                    if (normalizedStatus === 'completed' && existingLog.status !== 'completed') {
                        existingLog.status = 'completed';
                    }
                    if (duration && duration > (existingLog.duration || 0)) {
                        existingLog.duration = duration;
                    }
                    await existingLog.save();
                    return;
                }

                // Check if a $CALL_LOG$ message was already created for this conversation in the last 30 seconds
                let hasRecentCallMsg = false;
                if (convId) {
                    const existingMsg = await Message.findOne({
                        conversationId: convId,
                        content: { $regex: '^\\$CALL_LOG\\$' },
                        createdAt: { $gte: recentThreshold }
                    });
                    if (existingMsg) {
                        hasRecentCallMsg = true;
                    }
                }

                const newLog = await CallLog.create({
                    callSessionId: callSessionId || undefined,
                    caller: callerId,
                    receiver: targetReceiverId || undefined,
                    conversation: convId || undefined,
                    type: normalizedType,
                    status: normalizedStatus,
                    duration: duration || 0
                });

                const populatedLog = await CallLog.findById(newLog._id)
                    .populate('caller receiver')
                    .populate({
                        path: 'conversation',
                        populate: { path: 'participants', select: 'displayName avatarUrl techDiscipline username' }
                    });
                
                // Collect target user rooms to notify
                const targetRooms = new Set();
                if (callerId) targetRooms.add(getUserRoom(callerId));
                if (targetReceiverId) targetRooms.add(getUserRoom(targetReceiverId));

                if (convId) {
                    const conv = await Conversation.findById(convId);
                    if (conv && conv.participants) {
                        conv.participants.forEach(pId => {
                            targetRooms.add(getUserRoom(pId));
                        });

                        if (!hasRecentCallMsg) {
                            const newMessage = new Message({
                                conversationId: convId,
                                sender: callerId,
                                content: `$CALL_LOG$|${normalizedType}|${normalizedStatus}`,
                                caption: '',
                                sequence: await getNextMessageSequence(convId)
                            });
                            
                            await newMessage.save();
                            await newMessage.populate([
                                { path: 'sender', select: 'displayName avatarUrl' }
                            ]);
                            
                            await Conversation.findByIdAndUpdate(convId, {
                                lastMessage: newMessage._id,
                                updatedAt: new Date()
                            });
                            
                            conv.participants.forEach(pId => {
                                io.to(getUserRoom(pId)).emit('receive_message', newMessage);
                            });
                        }
                    }
                }

                targetRooms.forEach(room => {
                    io.to(room).emit('call_logged', populatedLog);
                });
            } catch(e) {
                console.error('Error logging call:', e);
            }
        });

        // 6. Live Pair Programming & Collaborative Code Sync
        socket.on('code:join', ({ conversationId, user }) => {
            if (!conversationId) return;
            const roomName = `code:${conversationId}`;
            socket.join(roomName);
            socket.to(roomName).emit('code:peer_joined', { user, socketId: socket.id });
        });

        socket.on('code:leave', ({ conversationId, user }) => {
            if (!conversationId) return;
            const roomName = `code:${conversationId}`;
            socket.leave(roomName);
            socket.to(roomName).emit('code:peer_left', { user, socketId: socket.id });
        });

        socket.on('code:change', ({ conversationId, code, language, cursor, senderId, senderName }) => {
            if (!conversationId) return;
            socket.to(`code:${conversationId}`).emit('code:update', {
                code,
                language,
                cursor,
                senderId,
                senderName,
                timestamp: Date.now()
            });
        });

        socket.on('code:run:start', ({ conversationId, senderName, language }) => {
            if (!conversationId) return;
            socket.to(`code:${conversationId}`).emit('code:run:starting', {
                senderName,
                language,
                timestamp: Date.now()
            });
        });

        socket.on('code:run:result', ({ conversationId, output, senderName, language, executionTimeMs, success }) => {
            if (!conversationId) return;
            socket.to(`code:${conversationId}`).emit('code:run:completed', {
                output,
                senderName,
                language,
                executionTimeMs,
                success,
                timestamp: Date.now()
            });
        });

        // 6b. Technical Interview & Mentorship Mode Sync
        socket.on('interview:join', ({ conversationId, user, role }, callback) => {
            if (!conversationId) return;
            const roomName = `interview:${conversationId}`;
            socket.join(roomName);

            const convIdStr = String(conversationId);
            let roomState = interviewRooms.get(convIdStr);
            if (!roomState) {
                roomState = {
                    problemId: 'two-sum',
                    durationMinutes: 45,
                    remainingSeconds: 45 * 60,
                    isRunning: false,
                    language: 'javascript',
                    code: '',
                    participants: []
                };
                interviewRooms.set(convIdStr, roomState);
            }

            // Record participant
            if (user) {
                const existingIndex = roomState.participants.findIndex(p => String(p.id || p._id) === String(user._id || user.id));
                const participantData = {
                    id: String(user._id || user.id),
                    name: user.displayName || user.name || 'Developer',
                    avatar: user.avatarUrl || user.avatar || '',
                    role: role || 'candidate',
                    socketId: socket.id
                };
                if (existingIndex !== -1) {
                    roomState.participants[existingIndex] = participantData;
                } else {
                    roomState.participants.push(participantData);
                }
            }

            socket.to(roomName).emit('interview:peer_joined', { user, role, socketId: socket.id });
            socket.to(roomName).emit('interview:participants_updated', roomState.participants);

            if (typeof callback === 'function') {
                callback(roomState);
            }
        });

        socket.on('interview:leave', ({ conversationId, user }) => {
            if (!conversationId) return;
            const roomName = `interview:${conversationId}`;
            socket.leave(roomName);

            const convIdStr = String(conversationId);
            const roomState = interviewRooms.get(convIdStr);
            if (roomState && user) {
                roomState.participants = roomState.participants.filter(p => String(p.id) !== String(user._id || user.id));
                socket.to(roomName).emit('interview:participants_updated', roomState.participants);
            }
            socket.to(roomName).emit('interview:peer_left', { user, socketId: socket.id });
        });

        socket.on('interview:state_update', ({ conversationId, update }) => {
            if (!conversationId || !update) return;
            const convIdStr = String(conversationId);
            let roomState = interviewRooms.get(convIdStr) || {};
            roomState = { ...roomState, ...update, lastUpdated: Date.now() };
            interviewRooms.set(convIdStr, roomState);

            socket.to(`interview:${conversationId}`).emit('interview:state_updated', update);
        });

        socket.on('interview:timer_sync', ({ conversationId, remainingSeconds, isRunning }) => {
            if (!conversationId) return;
            const convIdStr = String(conversationId);
            const roomState = interviewRooms.get(convIdStr);
            if (roomState) {
                roomState.remainingSeconds = remainingSeconds;
                roomState.isRunning = isRunning;
            }
            socket.to(`interview:${conversationId}`).emit('interview:timer_updated', { remainingSeconds, isRunning });
        });

        // 7. Drop-in Persistent Audio Huddle & Voice Lounge
        socket.on('huddle:get_active', (callback) => {
            if (typeof callback === 'function') {
                callback(getHuddleSummary());
            }
        });

        socket.on('huddle:join', ({ conversationId, user, isMuted = false }) => {
            if (!conversationId || !user) return;
            const convId = String(conversationId);
            const userId = String(user._id || user.id);

            if (!activeHuddles.has(convId)) {
                activeHuddles.set(convId, new Map());
            }

            const members = activeHuddles.get(convId);
            members.set(userId, {
                user,
                socketId: socket.id,
                isMuted: !!isMuted,
                isSpeaking: false,
                joinedAt: Date.now()
            });

            socket.data.huddleConvId = convId;
            socket.data.huddleUserId = userId;
            socket.join(`huddle:${convId}`);

            const memberList = Array.from(members.values()).map(m => ({
                id: String(m.user?._id || m.user?.id),
                name: m.user?.displayName || m.user?.name || 'Developer',
                avatar: m.user?.avatarUrl || m.user?.avatar || '',
                isMuted: m.isMuted,
                isSpeaking: m.isSpeaking,
                socketId: m.socketId
            }));

            // Notify everyone in the huddle room
            io.to(`huddle:${convId}`).emit('huddle:updated', {
                conversationId: convId,
                members: memberList,
                joinedUser: user
            });

            // Global broadcast for channel indicators
            io.emit('huddle:presence_updated', getHuddleSummary());
        });

        socket.on('huddle:leave', ({ conversationId, user }) => {
            const convId = String(conversationId || socket.data.huddleConvId || '');
            const userId = String(user?._id || user?.id || socket.data.huddleUserId || '');

            if (convId && activeHuddles.has(convId)) {
                const members = activeHuddles.get(convId);
                members.delete(userId);
                if (members.size === 0) {
                    activeHuddles.delete(convId);
                }
                socket.leave(`huddle:${convId}`);
                socket.data.huddleConvId = null;
                socket.data.huddleUserId = null;

                const memberList = Array.from(members.values()).map(m => ({
                    id: String(m.user?._id || m.user?.id),
                    name: m.user?.displayName || m.user?.name || 'Developer',
                    avatar: m.user?.avatarUrl || m.user?.avatar || '',
                    isMuted: m.isMuted,
                    isSpeaking: m.isSpeaking,
                    socketId: m.socketId
                }));

                io.to(`huddle:${convId}`).emit('huddle:updated', {
                    conversationId: convId,
                    members: memberList,
                    leftUserId: userId
                });

                io.emit('huddle:presence_updated', getHuddleSummary());
            }
        });

        socket.on('huddle:state_change', ({ conversationId, isMuted, isSpeaking }) => {
            const convId = String(conversationId || socket.data.huddleConvId || '');
            const userId = String(socket.data.huddleUserId || '');

            if (convId && activeHuddles.has(convId)) {
                const members = activeHuddles.get(convId);
                const member = members.get(userId);
                if (member) {
                    if (typeof isMuted === 'boolean') member.isMuted = isMuted;
                    if (typeof isSpeaking === 'boolean') member.isSpeaking = isSpeaking;
                    io.to(`huddle:${convId}`).emit('huddle:member_state', {
                        conversationId: convId,
                        userId,
                        isMuted: member.isMuted,
                        isSpeaking: member.isSpeaking
                    });
                }
            }
        });

        socket.on('huddle:signal', ({ toSocketId, signal, fromUser, conversationId }) => {
            if (toSocketId) {
                io.to(toSocketId).emit('huddle:signal', {
                    signal,
                    fromSocketId: socket.id,
                    fromUser,
                    conversationId
                });
            }
        });

        // 9. Group Audio & Video Calling
        socket.on('get_group_call_summary', (callback) => {
            if (typeof callback === 'function') callback(getGroupCallSummary());
        });

        socket.on('start_group_call', async ({ conversationId, callType, callerInfo, callSessionId }, acknowledge) => {
            try {
                const convIdStr = String(conversationId);
                const conv = await Conversation.findById(conversationId).populate('participants', 'displayName avatarUrl username');
                if (!conv) {
                    acknowledge?.({ ok: false, error: 'Group conversation not found.' });
                    return;
                }

                let call = activeGroupCalls.get(convIdStr);
                const isNewCall = !call || call.participants.size === 0;
                const sessionId = isNewCall ? (callSessionId || `${socket.data.userId}-${Date.now()}`) : call.callSessionId;
                const resolvedCallType = isNewCall ? ((callType === 'video') ? 'video' : 'audio') : call.callType;

                if (isNewCall) {
                    call = {
                        conversationId: convIdStr,
                        callSessionId: sessionId,
                        callerId: String(socket.data.userId),
                        callerInfo: callerInfo || { name: 'Someone' },
                        callType: resolvedCallType,
                        groupName: conv.name || 'Group Call',
                        groupAvatarUrl: conv.avatarUrl || '',
                        startedAt: Date.now(),
                        answeredAt: null,
                        hasBeenAnswered: false,
                        participants: new Map()
                    };
                    activeGroupCalls.set(convIdStr, call);
                }

                call.participants.set(String(socket.data.userId), {
                    userId: String(socket.data.userId),
                    socketId: socket.id,
                    user: callerInfo || { name: 'Someone' },
                    isVideoOff: call.callType === 'audio',
                    isMuted: false
                });

                socket.data.groupCallConvId = convIdStr;
                socket.join(`group_call:${convIdStr}`);

                // 1. Ring all other participants in the group if new call
                if (isNewCall) {
                    const ringPayload = {
                        isGroupCall: true,
                        conversationId: convIdStr,
                        groupName: conv.name || 'Group Call',
                        groupAvatarUrl: conv.avatarUrl || '',
                        callSessionId: sessionId,
                        callType: resolvedCallType,
                        callerInfo: callerInfo || { name: 'Someone' },
                        from: String(socket.data.userId)
                    };

                    conv.participants.forEach(p => {
                        const pId = String(p._id || p);
                        if (pId !== String(socket.data.userId)) {
                            io.to(getUserRoom(pId)).emit('call_user', ringPayload);
                        }
                    });
                } else {
                    // Notify ongoing call members
                    call.hasBeenAnswered = true;
                    if (!call.answeredAt) call.answeredAt = Date.now();
                    socket.to(`group_call:${convIdStr}`).emit('group_call:peer_joined', {
                        conversationId: convIdStr,
                        userId: String(socket.data.userId),
                        socketId: socket.id,
                        user: callerInfo || { name: 'Someone' },
                        participants: Array.from(call.participants.values())
                    });
                }

                // 2. Broadcast active group call summary
                io.emit('group_calls:presence_updated', getGroupCallSummary());

                acknowledge?.({ 
                    ok: true, 
                    callSessionId: sessionId,
                    callType: call.callType,
                    groupName: conv.name || 'Group Call',
                    participants: Array.from(call.participants.values())
                });
            } catch (err) {
                console.error('Error starting group call:', err);
                acknowledge?.({ ok: false, error: err.message });
            }
        });

        socket.on('join_group_call', async ({ conversationId, callSessionId, callType, user }, acknowledge) => {
            try {
                const convIdStr = String(conversationId);
                const userId = String(socket.data.userId || user?._id || user?.id);
                let call = activeGroupCalls.get(convIdStr);

                if (!call) {
                    const conv = await Conversation.findById(conversationId);
                    call = {
                        conversationId: convIdStr,
                        callSessionId: callSessionId || `${userId}-${Date.now()}`,
                        callerId: userId,
                        callerInfo: user,
                        callType: callType === 'audio' ? 'audio' : 'video',
                        groupName: conv?.name || 'Group Call',
                        groupAvatarUrl: conv?.avatarUrl || '',
                        startedAt: Date.now(),
                        answeredAt: Date.now(),
                        hasBeenAnswered: true,
                        participants: new Map()
                    };
                    activeGroupCalls.set(convIdStr, call);
                } else {
                    call.hasBeenAnswered = true;
                    if (!call.answeredAt) call.answeredAt = Date.now();
                }

                call.participants.set(userId, {
                    userId,
                    socketId: socket.id,
                    user,
                    isMuted: false,
                    isVideoOff: false
                });

                socket.data.groupCallConvId = convIdStr;
                socket.join(`group_call:${convIdStr}`);

                // Inform existing call participants that a new peer joined
                socket.to(`group_call:${convIdStr}`).emit('group_call:peer_joined', {
                    conversationId: convIdStr,
                    userId,
                    socketId: socket.id,
                    user,
                    participants: Array.from(call.participants.values())
                });

                io.emit('group_calls:presence_updated', getGroupCallSummary());

                acknowledge?.({
                    ok: true,
                    callSessionId: call.callSessionId,
                    callType: call.callType,
                    groupName: call.groupName,
                    participants: Array.from(call.participants.values())
                });
            } catch (err) {
                console.error('Error joining group call:', err);
                acknowledge?.({ ok: false, error: err.message });
            }
        });

        socket.on('leave_group_call', async ({ conversationId }) => {
            const convIdStr = String(conversationId || socket.data.groupCallConvId || '');
            const userId = String(socket.data.userId || '');

            if (convIdStr && activeGroupCalls.has(convIdStr)) {
                const call = activeGroupCalls.get(convIdStr);
                call.participants.delete(userId);
                socket.leave(`group_call:${convIdStr}`);
                socket.data.groupCallConvId = null;

                socket.to(`group_call:${convIdStr}`).emit('group_call:peer_left', {
                    conversationId: convIdStr,
                    userId,
                    socketId: socket.id
                });

                if (call.participants.size === 0) {
                    const wasAnswered = Boolean(call.answeredAt || call.hasBeenAnswered);
                    const duration = wasAnswered ? Math.max(1, Math.round((Date.now() - (call.answeredAt || call.startedAt)) / 1000)) : 0;
                    activeGroupCalls.delete(convIdStr);

                    // Notify all group participants that call ended / was cancelled so any ringing phones stop
                    try {
                        const conv = await Conversation.findById(convIdStr);
                        if (conv && Array.isArray(conv.participants)) {
                            conv.participants.forEach(p => {
                                const pId = String(p._id || p);
                                io.to(getUserRoom(pId)).emit('call_ended', { conversationId: convIdStr });
                            });
                        }
                    } catch (e) {
                        console.error('Error notifying group call ended:', e);
                    }

                    // Auto-log group call to CallLog and chat if not already logged
                    try {
                        const recentThreshold = new Date(Date.now() - 30000);
                        const resolvedType = call.callType === 'video' ? 'video' : 'audio';
                        const resolvedStatus = wasAnswered ? 'completed' : 'missed';

                        const existingCallLog = call.callSessionId
                            ? await CallLog.findOne({ callSessionId: call.callSessionId })
                            : await CallLog.findOne({ conversation: convIdStr, createdAt: { $gte: recentThreshold } });

                        if (!existingCallLog && call.callerId) {
                            const createdGroupLog = await CallLog.create({
                                callSessionId: call.callSessionId || undefined,
                                caller: call.callerId,
                                conversation: convIdStr,
                                type: resolvedType,
                                status: resolvedStatus,
                                duration
                            });
                            const populatedGroupLog = await CallLog.findById(createdGroupLog._id)
                                .populate('caller receiver')
                                .populate({
                                    path: 'conversation',
                                    populate: { path: 'participants', select: 'displayName avatarUrl techDiscipline username' }
                                });
                            const convDoc = await Conversation.findById(convIdStr).select('participants');
                            if (convDoc?.participants) {
                                convDoc.participants.forEach(pId => {
                                    io.to(getUserRoom(pId)).emit('call_logged', populatedGroupLog);
                                });
                            }
                        }

                        const existingMsg = await Message.findOne({
                            conversationId: convIdStr,
                            content: { $regex: '^\\$CALL_LOG\\$' },
                            createdAt: { $gte: recentThreshold }
                        });
                        if (!existingMsg) {
                            const callMessage = new Message({
                                conversationId: convIdStr,
                                sender: call.callerId,
                                content: `$CALL_LOG$|${resolvedType}|${resolvedStatus}|${duration}`,
                                sequence: await getNextMessageSequence(convIdStr)
                            });
                            await callMessage.save();
                            await callMessage.populate('sender', 'displayName avatarUrl username');
                            await Conversation.findByIdAndUpdate(convIdStr, {
                                lastMessage: callMessage._id,
                                updatedAt: new Date()
                            });
                            io.to(convIdStr).emit('receive_message', callMessage);
                        }
                    } catch (logErr) {
                        console.error('Failed to log group call end:', logErr);
                    }
                }

                io.emit('group_calls:presence_updated', getGroupCallSummary());
            }
        });

        socket.on('group_call:signal', ({ toSocketId, signal, fromUser, conversationId }) => {
            if (toSocketId) {
                io.to(toSocketId).emit('group_call:signal', {
                    signal,
                    fromSocketId: socket.id,
                    fromUser,
                    conversationId
                });
            }
        });

        socket.on('upgrade_to_group_call', ({ targetUserId, conversationId, callSessionId, callType }) => {
            if (!targetUserId || !conversationId) return;
            io.to(getUserRoom(targetUserId)).emit('upgrade_to_group_call', {
                conversationId: String(conversationId),
                callSessionId,
                callType
            });
        });

        // 10. Track User Going Offline
        socket.on('disconnect', () => {
            // Clean up group call membership if user was in a group call
            const groupCallConvId = socket.data.groupCallConvId;
            if (groupCallConvId && activeGroupCalls.has(groupCallConvId)) {
                const call = activeGroupCalls.get(groupCallConvId);
                const uid = String(socket.data.userId || '');
                call.participants.delete(uid);
                socket.to(`group_call:${groupCallConvId}`).emit('group_call:peer_left', {
                    conversationId: groupCallConvId,
                    userId: uid,
                    socketId: socket.id
                });
                if (call.participants.size === 0) {
                    const wasAnswered = Boolean(call.answeredAt || call.hasBeenAnswered);
                    const duration = wasAnswered ? Math.max(1, Math.round((Date.now() - (call.answeredAt || call.startedAt)) / 1000)) : 0;
                    activeGroupCalls.delete(groupCallConvId);

                    try {
                        Conversation.findById(groupCallConvId).then(conv => {
                            if (conv && Array.isArray(conv.participants)) {
                                conv.participants.forEach(p => {
                                    const pId = String(p._id || p);
                                    io.to(getUserRoom(pId)).emit('call_ended', { conversationId: groupCallConvId });
                                });
                            }
                        }).catch(() => {});
                    } catch (e) {}

                    try {
                        const recentThreshold = new Date(Date.now() - 30000);
                        Message.findOne({
                            conversationId: groupCallConvId,
                            content: { $regex: '^\\$CALL_LOG\\$' },
                            createdAt: { $gte: recentThreshold }
                        }).then(existingMsg => {
                            if (!existingMsg) {
                                getNextMessageSequence(groupCallConvId).then(seq => {
                                    const callMessage = new Message({
                                        conversationId: groupCallConvId,
                                        sender: call.callerId,
                                        content: `$CALL_LOG$|${call.callType}|${wasAnswered ? 'completed' : 'missed'}|${duration}`,
                                        sequence: seq
                                    });
                                    callMessage.save().then(saved => {
                                        saved.populate('sender', 'displayName avatarUrl username').then(pop => {
                                            Conversation.findByIdAndUpdate(groupCallConvId, {
                                                lastMessage: saved._id,
                                                updatedAt: new Date()
                                            }).catch(() => {});
                                            io.to(groupCallConvId).emit('receive_message', pop);
                                        }).catch(() => {});
                                    }).catch(() => {});
                                }).catch(() => {});
                            }
                        }).catch(() => {});
                    } catch (logErr) {}
                }
                io.emit('group_calls:presence_updated', getGroupCallSummary());
            }

            // Clean up huddle membership if user was in a huddle
            const huddleConvId = socket.data.huddleConvId;
            const huddleUserId = socket.data.huddleUserId;
            if (huddleConvId && activeHuddles.has(huddleConvId)) {
                const members = activeHuddles.get(huddleConvId);
                members.delete(huddleUserId);
                if (members.size === 0) {
                    activeHuddles.delete(huddleConvId);
                }
                io.to(`huddle:${huddleConvId}`).emit('huddle:updated', {
                    conversationId: huddleConvId,
                    members: Array.from(members.values()),
                    leftUserId: huddleUserId
                });
                io.emit('huddle:presence_updated', getHuddleSummary());
            }

            const userId = socket.data.userId;
            if (userId) {
                const userSockets = onlineUsers.get(userId);
                if (userSockets) {
                    userSockets.delete(socket.id);
                }
                if (userSockets?.size === 0) {
                    onlineUsers.delete(userId);
                }
                io.emit('presence_update', Array.from(onlineUsers.keys()));
            }
            console.log(`Client disconnected: ${socket.id}`);
        });
    });
};
