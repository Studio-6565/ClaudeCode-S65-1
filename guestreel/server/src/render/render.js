import fs from 'node:fs';
import path from 'node:path';
import { ffmpeg } from '../lib/proc.js';
import { fitFrame } from './filters.js';
import { FONT_BOLD, FONT_REGULAR, dirs } from '../config.js';

const X264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-g', '60', '-video_track_timescale', '30000'];
const FADE_S = 0.3;

/**
 * Render an EDL to an MP4.
 *
 * Picture: every segment is rendered to an identical-format H.264 chunk, then
 * stream-copied together (fast, no generation loss).
 * Sound: built separately as continuous runs. When the picture cuts between synced
 * angles but the audio source doesn't change, the audio doesn't cut either, which is
 * what makes a multicam edit feel like one moment instead of a pile of clips.
 */
export async function renderEdl(edl, mediaById, { outPath, musicPath, onProgress = () => {} }) {
  const work = fs.mkdtempSync(path.join(dirs.tmp, 'render-'));
  try {
    const { width: W, height: H, fps, segments } = edl;
    const chunks = [];

    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const out = path.join(work, `v${String(i).padStart(4, '0')}.mp4`);
      const secs = s.frames / fps;
      const fades = [
        s.fadeIn ? `fade=t=in:st=0:d=${FADE_S}` : null,
        s.fadeOut ? `fade=t=out:st=${Math.max(0, secs - FADE_S).toFixed(3)}:d=${FADE_S}` : null,
      ].filter(Boolean).join(',');
      const post = (label) => `[${label}]fps=${fps}${fades ? ',' + fades : ''}[out]`;

      if (s.type === 'title') {
        const big = Math.round(Math.min(W, H) * 0.085);
        const small = Math.round(big * 0.42);
        const lines = s.lines || [];
        const txt = (line, j) => {
          const f = path.join(work, `t${i}_${j}.txt`);
          fs.writeFileSync(f, line);
          const size = j === 0 ? big : small;
          const font = j === 0 ? FONT_BOLD : FONT_REGULAR;
          const y = j === 0 ? `(h/2)-text_h-${Math.round(small * 0.3)}` : `(h/2)+${Math.round(small * 0.6)}`;
          return `drawtext=fontfile=${font}:textfile=${f}:fontcolor=white:fontsize=${size}:x=(w-text_w)/2:y=${y}`;
        };
        const draw = lines.length ? lines.map(txt).join(',') : 'null';
        await ffmpeg([
          '-f', 'lavfi', '-i', `color=c=0x0b0b0c:s=${W}x${H}:r=${fps}:d=${secs.toFixed(3)}`,
          '-filter_complex', `[0:v]${draw}[t];${post('t')}`,
          '-map', '[out]', '-frames:v', String(s.frames), ...X264, '-an', out,
        ]);
      } else if (s.type === 'photo') {
        const m = mediaById.get(s.mediaId);
        // Gentle push-in so stills don't feel dead.
        const zoom = `scale=${W * 2}:${H * 2},zoompan=z='1+0.0006*on':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${s.frames}:s=${W}x${H}:fps=${fps}`;
        await ffmpeg([
          '-loop', '1', '-framerate', String(fps), '-t', secs.toFixed(3), '-i', m.storage_path,
          '-filter_complex', `${fitFrame({ srcW: m.width, srcH: m.height, W, H, hdr: false, output: 'f' })};[f]${zoom}[z];${post('z')}`,
          '-map', '[out]', '-frames:v', String(s.frames), ...X264, '-an', out,
        ]);
      } else {
        const m = mediaById.get(s.mediaId);
        await ffmpeg([
          '-ss', (s.in / 1000).toFixed(3), '-i', m.storage_path,
          '-filter_complex', `${fitFrame({ srcW: m.width, srcH: m.height, W, H, hdr: !!m.hdr, output: 'f' })};${post('f')}`,
          '-map', '[out]', '-frames:v', String(s.frames), ...X264, '-an', out,
        ]);
      }
      chunks.push(out);
      onProgress((i + 1) / (segments.length + 3));
    }

    const listFile = path.join(work, 'video.txt');
    fs.writeFileSync(listFile, chunks.map((c) => `file '${c}'`).join('\n'));
    const video = path.join(work, 'video.mp4');
    await ffmpeg(['-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', video]);
    onProgress((segments.length + 1) / (segments.length + 3));

    // ---- audio runs
    const runs = [];
    for (const s of segments) {
      const src = s.type === 'clip' && s.audio ? s.audio : null;
      const last = runs[runs.length - 1];
      const contiguous = last && src && last.mediaId === src.mediaId && Math.abs(last.in + last.ms - src.in) < 40 && !s.fadeIn && !last.fadeOut;
      if (contiguous) { last.frames += s.frames; last.ms += s.dur; last.fadeOut = s.fadeOut; }
      else runs.push({ mediaId: src?.mediaId || null, in: src?.in || 0, frames: s.frames, ms: s.dur, fadeIn: s.fadeIn, fadeOut: s.fadeOut });
    }
    const wavs = [];
    for (let i = 0; i < runs.length; i++) {
      const r = runs[i];
      const secs = (r.frames / fps).toFixed(4);
      const out = path.join(work, `a${String(i).padStart(4, '0')}.wav`);
      const fadeD = r.mediaId ? FADE_S : 0.02;
      const af = [
        'aresample=48000', 'aformat=sample_fmts=s16:channel_layouts=stereo', 'apad', `atrim=0:${secs}`,
        `afade=t=in:d=${r.fadeIn ? FADE_S : 0.015}`,
        `afade=t=out:st=${Math.max(0, r.frames / fps - (r.fadeOut ? fadeD : 0.015)).toFixed(4)}:d=${r.fadeOut ? fadeD : 0.015}`,
      ].join(',');
      if (r.mediaId) {
        const m = mediaById.get(r.mediaId);
        await ffmpeg(['-ss', (r.in / 1000).toFixed(3), '-i', m.storage_path, '-vn', '-af', af, '-t', secs, out]);
      } else {
        await ffmpeg(['-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo`, '-t', secs, '-c:a', 'pcm_s16le', out]);
      }
      wavs.push(out);
    }
    const aList = path.join(work, 'audio.txt');
    fs.writeFileSync(aList, wavs.map((w) => `file '${w}'`).join('\n'));
    const dialog = path.join(work, 'dialog.wav');
    await ffmpeg(['-f', 'concat', '-safe', '0', '-i', aList, '-c', 'copy', dialog]);
    onProgress((segments.length + 2) / (segments.length + 3));

    // ---- final mix + mux
    const total = segments.reduce((s, x) => s + x.frames, 0) / fps;
    const T = total.toFixed(3);
    const args = ['-i', video, '-i', dialog];
    let filter;
    if (musicPath && fs.existsSync(musicPath)) {
      args.push('-stream_loop', '-1', '-i', musicPath);
      // Music ducks under speech/cheering via sidechain compression, fades out at the end.
      filter =
        `[1:a]loudnorm=I=-18:TP=-2:LRA=11,aresample=48000,asplit=2[d1][d2];` +
        `[2:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:${T},volume=0.45[m];` +
        `[m][d1]sidechaincompress=threshold=0.04:ratio=10:attack=15:release=450[md];` +
        `[d2][md]amix=inputs=2:duration=first:normalize=0,afade=t=out:st=${Math.max(0, total - 2.5).toFixed(3)}:d=2.5,alimiter=limit=0.95[a]`;
    } else {
      filter = `[1:a]loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000,alimiter=limit=0.95[a]`;
    }
    await ffmpeg([...args, '-filter_complex', filter, '-map', '0:v', '-map', '[a]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', T, '-movflags', '+faststart', outPath]);
    onProgress(1);
    return { durationMs: Math.round(total * 1000) };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
