import express from "express";
import ChatController from "../controllers/ChatController";

const ChatRoute = express.Router();

ChatRoute.get('/health', ChatController.healthCheck);

// OpenAI
ChatRoute.post('/talkBasic', ChatController.basicResponse);
ChatRoute.post('/talkStream', ChatController.streamResponse);
ChatRoute.get('/listModels/openAi', ChatController.listModels);

// Ollama
ChatRoute.post('/talk/:mode', ChatController.getResponseFromModel);
ChatRoute.get('/listModels', ChatController.getChatModelsList);

// llama.cpp
ChatRoute.post('/llamaCpp/:mode', ChatController.getResponseFromLlamaCpp);

export default ChatRoute;
