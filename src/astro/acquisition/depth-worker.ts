/** measureDepth on its own thread: a session's frames take half a minute of arithmetic. */
import fs from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { errMsg } from '../../log.js';
import { measureDepth } from './depth.js';

const { files, sensor } = workerData as { files: string[]; sensor: { ePerAdu: number; readNoiseAdu: number } };
measureDepth(files, (f) => fs.promises.readFile(f), sensor).then(
  (result) => parentPort!.postMessage({ result }),
  (err) => parentPort!.postMessage({ error: errMsg(err) }),
);
