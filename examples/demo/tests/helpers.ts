import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const appUrl = (file: string): string =>
  pathToFileURL(path.join(__dirname, '..', 'app', file)).href;
