import { openDB } from './db.js';
import { createApp } from './app.js';
const db = openDB();
const port = Number(process.env.PORT || 3000);
const server = createApp(db).listen(port, process.env.HOST || '127.0.0.1', () =>
  console.log(`Антракт: http://localhost:${port}`),
);
server.on('error', error => {
  console.error(`Не удалось запустить сервер: ${error.code}. Проверьте порт ${port}.`);
  db.close();
  process.exitCode = 1;
});
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () =>
    server.close(() => {
      db.close();
      process.exit(0);
    }),
  );
