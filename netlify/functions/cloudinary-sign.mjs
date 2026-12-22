import { createHash, randomBytes } from 'node:crypto';
import { json, methodNotAllowed, readJson, safeString, verifyBearer } from './_shared.mjs';

export default async request => {
  if (request.method === 'OPTIONS') return json({}, 204);
  if (request.method !== 'POST') return methodNotAllowed();

  try {
    await verifyBearer(request, true);

    const cloudName = String(process.env.CLOUDINARY_CLOUD_NAME || '').trim();
    const apiKey = String(process.env.CLOUDINARY_API_KEY || '').trim();
    const apiSecret = String(process.env.CLOUDINARY_API_SECRET || '').trim();
    if (!cloudName || !apiKey || !apiSecret) {
      return json({
        error: 'Cloudinary is not configured. Add CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY and CLOUDINARY_API_SECRET in Netlify.'
      }, 503);
    }

    const input = await readJson(request);
    const baseName = safeString(input.fileName || 'ayurelle-image', 100)
      .replace(/\\.[^.]+$/, '')
      .normalize('NFKD')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 65) || 'ayurelle-image';

    const timestamp = Math.floor(Date.now() / 1000);
    // Avoid folder/overwrite parameters here. They are not needed for unique IDs
    // and avoiding them keeps the signature compatible with both Cloudinary
    // dynamic-folder and legacy-folder product environments.
    const publicId = `ayurelle-products-${baseName}-${timestamp}-${randomBytes(3).toString('hex')}`;
    const params = { public_id: publicId, timestamp: String(timestamp) };
    const canonical = Object.keys(params).sort().map(key => `${key}=${params[key]}`).join('&');
    const signature = createHash('sha1').update(canonical + apiSecret).digest('hex');

    return json({ cloudName, apiKey, timestamp, publicId, signature });
  } catch (error) {
    return json(
      { error: error.statusCode ? error.message : 'Could not prepare a secure image upload.' },
      error.statusCode || 500
    );
  }
};
