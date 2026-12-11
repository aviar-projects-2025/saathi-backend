import mongoose from "mongoose";
import Chat from "./chat.model.js";
import { getBlockStatusService } from "./block.service.js";
export const registerChatSocket = (io, socket) => {
  const handleTyping = async (data, event) => {
    try {
      const userId = socket.userId;
      const chatId = data?.chatId;
      if (!userId || !mongoose.Types.ObjectId.isValid(chatId)) return;
      const chat = await Chat.findOne({ _id: chatId, participants: userId });
      if (!chat) return;
      const receiverId = chat.participants.find(p => String(p) !== String(userId));
      if (!receiverId) return;
      const status = await getBlockStatusService({ userId, otherUserId: receiverId });
      if (status.isBlocked) return;
      io.to(String(receiverId)).emit(event, {chatId: String(chatId), userId: String(userId)});
    } catch (error) { console.error(`${event} error:`, error); }
  };
  socket.on("chat:typing:start", data => handleTyping(data, "chat:typing:start"));
  socket.on("chat:typing:stop", data => handleTyping(data, "chat:typing:stop"));
};