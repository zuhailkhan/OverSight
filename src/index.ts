import { config } from './config/config';  // must be first: loads .env
import express, { Application, NextFunction, Request, Response } from 'express';
import Logging from './library/Logging';
import ChatRoute from './routes/ChatRoute';

const app: Application = express();

// CORS: allow the configured client origin only.
app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin === config.CLIENT_ORIGIN) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Methods', 'GET,POST');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    }
    if (req.method === 'OPTIONS') {
        res.sendStatus(204);
        return;
    }
    next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use((req, res, next) => {
    Logging.info(`${req.method} ${req.url} — ${req.socket.remoteAddress}`);
    res.on('finish', () => {
        Logging.info(`${req.method} ${req.url} — ${res.statusCode}`);
    });
    next();
});

app.use('/Chat', ChatRoute);

app.listen(config.PORT, () => {
    Logging.log(`Server is running on port ${config.PORT}`);
});
