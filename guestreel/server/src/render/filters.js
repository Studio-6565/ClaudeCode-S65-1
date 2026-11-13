/**
 * iPhones record HDR (HLG / Dolby Vision) by default. Without tone-mapping, HDR footage
 * converted to normal SDR H.264 looks grey and washed out. Scale first (cheap), then tonemap.
 */
export function toSdr(hdr) {
  if (!hdr) return '';
  return 'zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p,';
}

/**
 * Fit any source into W×H. Close aspect ratios get a centre crop; mismatched ones
 * (vertical phone clip in a 16:9 film, or the reverse) get a blurred fill behind them.
 * Returns a filter_complex fragment reading [in] and writing [out].
 */
export function fitFrame({ srcW, srcH, W, H, hdr, input = '0:v', output = 'v' }) {
  const srcAspect = srcW && srcH ? srcW / srcH : W / H;
  const dstAspect = W / H;
  const ratio = srcAspect / dstAspect;
  const pre = `[${input}]setsar=1,`;
  const tone = toSdr(hdr);
  if (ratio > 0.82 && ratio < 1.22) {
    return `${pre}scale=${W}:${H}:force_original_aspect_ratio=increase,${tone}crop=${W}:${H},setsar=1,format=yuv420p[${output}]`;
  }
  const bw = Math.round(W / 8 / 2) * 2;
  const bh = Math.round(H / 8 / 2) * 2;
  return (
    `${pre}scale=${W}:${H}:force_original_aspect_ratio=decrease:force_divisible_by=2,${tone}split=2[fg][bgsrc];` +
    `[bgsrc]scale=${bw}:${bh}:force_original_aspect_ratio=increase,crop=${bw}:${bh},boxblur=6:2,eq=brightness=-0.10:saturation=0.8,scale=${W}:${H}[bg];` +
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1,format=yuv420p[${output}]`
  );
}

/** Escape text for ffmpeg drawtext. */
export function drawtextEscape(s) {
  return String(s).replace(/\\/g, '\\\\\\\\').replace(/'/g, '\u2019').replace(/:/g, '\\:').replace(/%/g, '\\%').replace(/,/g, '\\,');
}
