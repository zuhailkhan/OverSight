// Loads .env with Node's built-in loader, then exposes the settings the server needs.
// Import this module before any other local module, so every module that reads
// process.env at load time sees the values from .env.

try {
    process.loadEnvFile();
} catch (error) {
    // No .env file is fine: the real environment is used instead.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

export const config = {
    PORT: Number(process.env.PORT ?? 8013),
    CLIENT_ORIGIN: process.env.CLIENT_ORIGIN ?? 'http://localhost:8014',
};
