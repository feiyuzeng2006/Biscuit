import { tokens } from './syntax.mjs';

self.onmessage = ({ data }) => {
  try { self.postMessage(tokens(data.extension, data.text)); }
  catch { self.postMessage([]); }
};

