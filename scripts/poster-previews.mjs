import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const data = process.env.DATA_DIR || 'data';
const posters = process.env.POSTER_DIR || 'public/posters';
const output = path.join(data, 'poster-previews.json');
const manifest = path.join(data, 'poster-manifest.json');
if (!fs.existsSync(manifest)) process.exit(0);

const names = new Set(Object.values(JSON.parse(fs.readFileSync(manifest, 'utf8'))));
const cache = fs.existsSync(output) ? JSON.parse(fs.readFileSync(output, 'utf8')) : {};
const previews = {};
let generated = 0;
for (const name of names) {
  const file = path.join(posters, name);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) continue;
  const version = stat.size + ':' + stat.mtimeMs;
  const variants = [];
  if (name.endsWith('-800.webp')) {
    const { width } = await sharp(file).metadata().catch(() => ({}));
    for (const size of [224, 320, 400, 600]) {
      if (!width || width <= size) continue;
      const target = path.join(posters, name.replace('.webp', '-card' + size + '.webp'));
      if (!fs.statSync(target, { throwIfNoEntry: false })?.size) {
        const bytes = await sharp(file).resize(size).webp({ quality: size < 400 ? 78 : 82 }).toBuffer();
        fs.writeFileSync(target, bytes);
      }
      variants.push(size);
    }
  }
  if (cache[name]?.version === version) {
    previews[name] = { ...cache[name], variants };
    continue;
  }
  try {
    const image = await sharp(file)
      .resize(12, 18, { fit: 'cover' })
      .webp({ quality: 45 })
      .toBuffer();
    previews[name] = { version, variants, src: 'data:image/webp;base64,' + image.toString('base64') };
    generated++;
  } catch (error) {
    console.warn('Poster preview skipped', name, error.message);
  }
}
const temp = output + '.' + process.pid + '.tmp';
fs.writeFileSync(temp, JSON.stringify(previews));
fs.renameSync(temp, output);
console.log('Poster previews', Object.keys(previews).length, 'generated', generated);
