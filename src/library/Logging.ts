// Small console logger with coloured level labels, using Node's built-in styleText.

import { styleText } from 'node:util';

type Colour = Parameters<typeof styleText>[0];

function write(colour: Colour, brightColour: Colour, label: string, args: unknown) {
    const prefix = styleText(colour, `${new Date().toLocaleString()} [${label}]`);
    console.log(prefix, typeof args === 'string' ? styleText(brightColour, args) : args);
}

export default class Logging {
    public static log = (args: unknown) => Logging.info(args);
    public static info = (args: unknown) => write('blue', 'blueBright', 'INFO', args);
    public static warn = (args: unknown) => write('yellow', 'yellowBright', 'WARNING', args);
    public static error = (args: unknown) => write('red', 'redBright', 'ERROR', args);
}
