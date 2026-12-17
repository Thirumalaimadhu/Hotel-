import express from 'express';
import multer from 'multer';
import pg from 'pg';
import fs from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'uploads');
mkdirSync(dir, { recursive: true });
const db = new pg.Pool({ connectionString: process.env.DATABASE_URL || 'postgres://postgres:postgres@localhost:5432/hotels' });
const types = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const upload = multer({
  storage: multer.diskStorage({ destination: dir, filename: (req, file, cb) => cb(null, randomUUID() + types[file.mimetype]) }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => types[file.mimetype] ? cb(null, true) : cb(fail(400, 'Image must be JPG, PNG or WEBP'))
}).single('image');

const fail = (status, message) => Object.assign(new Error(message), { status });
const removeFile = p => p ? fs.unlink(path.join(dir, path.basename(p))).catch(() => {}) : null;
const COLS = 'id, title, description, latitude, longitude, price::float AS price, image_path AS image';
// Express 4 does not catch async errors by itself; this also removes orphaned uploads.
const wrap = fn => (req, res, next) => fn(req, res).catch(async e => { await removeFile(req.file?.filename); next(e); });
const getId = req => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1 || id > 2147483647) throw fail(400, 'Invalid hotel id');
  return id;
};
function values(body = {}) {
  const title = String(body.title ?? '').trim(), description = String(body.description ?? '').trim();
  const num = v => String(v ?? '').trim() === '' ? NaN : Number(v);
  const lat = num(body.latitude), lng = num(body.longitude), price = num(body.price);
  if (title.length < 3 || title.length > 120) throw fail(400, 'Title must be 3–120 characters');
  if (description.length < 10 || description.length > 2000) throw fail(400, 'Description must be 10–2000 characters');
  if (!(lat >= -90 && lat <= 90)) throw fail(400, 'Latitude must be between -90 and 90');
  if (!(lng >= -180 && lng <= 180)) throw fail(400, 'Longitude must be between -180 and 180');
  if (!(price >= 0.01 && price <= 99999999)) throw fail(400, 'Price must be between 0.01 and 99999999');
  return [title, description, lat, lng, price];
}

const app = express();
app.use('/uploads', express.static(dir));

app.get('/api/hotels', wrap(async (req, res) => {
  const { title = '', minPrice, maxPrice } = req.query;
  const where = [], args = [];
  const add = (sql, v) => { args.push(v); where.push(sql + ' $' + args.length); };
  if (title) add('title ILIKE', '%' + String(title).replace(/[\\%_]/g, '\\$&') + '%');
  for (const [v, op] of [[minPrice, 'price >='], [maxPrice, 'price <=']]) {
    if (v === undefined || v === '') continue;
    if (!Number.isFinite(Number(v))) throw fail(400, 'Price filter must be a number');
    add(op, Number(v));
  }
  const clause = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 5, 1), 50);
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  const count = await db.query('SELECT COUNT(*)::int AS total FROM hotels' + clause, args);
  const rows = await db.query(`SELECT ${COLS} FROM hotels${clause} ORDER BY id DESC LIMIT $${args.length + 1} OFFSET $${args.length + 2}`, [...args, limit, offset]);
  res.json({ items: rows.rows, total: count.rows[0].total });
}));

app.get('/api/hotels/:id', wrap(async (req, res) => {
  const { rows } = await db.query(`SELECT ${COLS} FROM hotels WHERE id = $1`, [getId(req)]);
  if (!rows[0]) throw fail(404, 'Hotel not found');
  res.json(rows[0]);
}));

app.post('/api/hotels', upload, wrap(async (req, res) => {
  if (!req.file) throw fail(400, 'Image is required');
  const { rows } = await db.query(
    `INSERT INTO hotels (title, description, latitude, longitude, price, image_path)
     VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${COLS}`,
    [...values(req.body), '/uploads/' + req.file.filename]);
  res.status(201).json(rows[0]);
}));

app.put('/api/hotels/:id', upload, wrap(async (req, res) => {
  const id = getId(req), v = values(req.body);
  const old = (await db.query('SELECT image_path FROM hotels WHERE id = $1', [id])).rows[0];
  if (!old) throw fail(404, 'Hotel not found');
  const image = req.file ? '/uploads/' + req.file.filename : old.image_path;
  const { rows } = await db.query(
    `UPDATE hotels SET title=$1, description=$2, latitude=$3, longitude=$4, price=$5, image_path=$6
     WHERE id=$7 RETURNING ${COLS}`, [...v, image, id]);
  if (req.file) await removeFile(old.image_path);
  res.json(rows[0]);
}));

// Pass ?deleteImage=false to keep the file on disk.
app.delete('/api/hotels/:id', wrap(async (req, res) => {
  const { rows } = await db.query('DELETE FROM hotels WHERE id = $1 RETURNING image_path', [getId(req)]);
  if (!rows[0]) throw fail(404, 'Hotel not found');
  if (req.query.deleteImage !== 'false') await removeFile(rows[0].image_path);
  res.json({ message: 'Hotel deleted' });
}));

app.use((e, req, res, next) => {
  const status = e instanceof multer.MulterError ? 400 : e.status || 500;
  if (status === 500) console.error(e);
  res.status(status).json({ message: status === 500 ? 'Server error' : e.code === 'LIMIT_FILE_SIZE' ? 'Image must be under 2 MB' : e.message });
});
app.listen(process.env.PORT || 5000, () => console.log('API ready'));
