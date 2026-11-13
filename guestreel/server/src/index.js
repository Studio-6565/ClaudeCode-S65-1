import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { Server, EVENTS } from '@tus/server';
import { FileStore } from '@tus/file-store';
import { PORT, MAX_UPLOAD_BYTES, ROOT_DIR, dirs } from './config.js';
import { db } from './db.js';
import { api, registerUpload, guestFromToken } from './routes/api.js';
import { resumePending } from './jobs.js';

const app = express();
app.disable('x-powered-by');

// ---------------------------------------------------------------- resumable uploads
// tus lets a guest's upload survive the venue wifi dropping, the phone locking, or the
// browser being closed: it picks up from the last byte the server received.
const tus = new Server({
  path: '/api/uploads',
  relativeLocation: true,
  respectForwardedHeaders: true,
  datastore: new FileStore({ directory: dirs.incoming, expirationPeriodInMilliseconds: 3 * 86400000 }),
  maxSize: MAX_UPLOAD_BYTES,
  async onUploadCreate(req, upload) {
    const md = upload.metadata || {};
    const guest = guestFromToken(md.guestToken);
    if (!guest) throw { status_code: 401, body: 'Unknown guest\n' };
    const ev = db.prepare('SELECT uploads_open FROM events WHERE id = ?').get(guest.event_id);
    if (!ev?.uploads_open) throw { status_code: 403, body: 'Uploads are closed for this event\n' };
    if (!/^(image|video)\//.test(md.filetype || '')) throw { status_code: 415, body: 'Only photos and videos\n' };
    return {};
  },
  async onUploadFinish(req, upload) {
    const md = upload.metadata || {};
    const guest = guestFromToken(md.guestToken);
    if (!guest) throw { status_code: 401, body: 'Unknown guest\n' };
    const mediaId = registerUpload({ guest, tmpPath: path.join(dirs.incoming, upload.id), size: upload.size, metadata: md });
    return { headers: { 'X-Media-Id': mediaId } };
  },
});
tus.on(EVENTS.POST_TERMINATE, () => {});

const uploadApp = express();
uploadApp.all('*', tus.handle.bind(tus));
app.use('/api/uploads', uploadApp);

// ---------------------------------------------------------------- API + web app
app.use('/api', api);

const webDist = path.resolve(ROOT_DIR, '..', 'web', 'dist');
if (fs.existsSync(webDist)) {
  app.use(express.static(webDist, { index: false, maxAge: '1h' }));
  app.get(/^\/(?!api\/).*/, (req, res) => res.sendFile(path.join(webDist, 'index.html')));
}

app.use((err, req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong' });
});

resumePending();

// Periodically clear abandoned partial uploads.
setInterval(() => tus.cleanUpExpiredUploads().catch(() => {}), 6 * 3600000).unref();

app.listen(PORT, () => console.log(`GuestReel server on http://localhost:${PORT}`));
