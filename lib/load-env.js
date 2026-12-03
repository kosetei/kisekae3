// .env を他の lib より先に読み込むための副作用専用 import
// (Node 18 では --env-file が使えないため、コード側で読む。詳しくは lib/env.js)
import { loadDotEnvFile } from './env.js';

loadDotEnvFile();
