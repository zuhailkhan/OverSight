import { config } from './config/config';  // must be first: loads .env
import express, { Application, NextFunction, Request, Response } from 'express';
import path from 'node:path';
import Logging from './library/Logging';
import ChatRoute from './routes/ChatRoute';
import { createOpenAIRouter } from './routes/OpenAIRoute';
import { moderator } from './Services/ModerationQueue/moderator';
import { openAiBaseUrl } from './Services/OpenAIService/type';

const app: Application = express();

// CORS: allow the configured client origin only.
app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin === config.CLIENT_ORIGIN) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }
    if (req.method === 'OPTIONS') {
        res.sendStatus(204);
        return;
    }
    next();
});

app.use(express.json({ limit: '4mb' }));  // chat histories can be long
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
    Logging.info(`${req.method} ${req.url} — ${req.socket.remoteAddress}`);
    res.on('finish', () => {
        Logging.info(`${req.method} ${req.url} — ${res.statusCode}`);
    });
    next();
});

app.use('/Chat', ChatRoute);

// Demo page: http://localhost:<PORT>/demo
app.use('/demo', express.static(path.resolve(__dirname, '../public/demo')));

// OpenAI-compatible endpoints: point an OpenAI client's base URL at http://localhost:<PORT>/v1.
app.use('/v1', createOpenAIRouter({
    upstreamUrl: () => openAiBaseUrl,
    apiKey: process.env.OPENAI_API_KEY,
    moderator,
}));

app.listen(config.PORT, () => {
    Logging.log(`Server is running on port ${config.PORT}`);
});
