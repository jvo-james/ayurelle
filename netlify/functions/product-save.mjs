import { getAdminServices, json, methodNotAllowed, readJson, verifyBearer } from './_shared.mjs';

const MAX_PRODUCT_BYTES = 850 * 1024;
const MAX_IMAGES = 12;

function fail(message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode });
}

function cloneJsonValue(value, depth = 0) {
  if (depth > 20) fail('The product details contain too many nested levels.');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('The product details contain an invalid number.');
    return value;
  }
  if (Array.isArray(value)) return value.map(item => cloneJsonValue(item, depth + 1));
  if (typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') continue;
      output[key] = cloneJsonValue(item, depth + 1);
    }
    return output;
  }
  fail('The product contains a value that cannot be saved.');
}

function validateSlug(value, label = 'Product') {
  const slug = String(value || '').trim().toLowerCase();
  if (!slug || slug.length > 120 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    fail(`${label} slug is invalid. Use lowercase letters, numbers and hyphens.`);
  }
  return slug;
}

function isSameSavedProduct(existing, product) {
  const fields = ['slug', 'name', 'category', 'price', 'size', 'short', 'description', 'images', 'imageUrl', 'useRepositoryImages'];
  return fields.every(field => JSON.stringify(existing?.[field] ?? null) === JSON.stringify(product?.[field] ?? null));
}

function cleanProduct(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Product details are missing or invalid.');
  const product = cloneJsonValue(input);
  delete product.id;
  delete product.createdAt;
  delete product.updatedAt;

  product.slug = validateSlug(product.slug);
  product.name = String(product.name || '').trim().slice(0, 160);
  product.category = validateSlug(product.category, 'Category');
  product.short = String(product.short || '').trim().slice(0, 500);
  product.description = String(product.description || '').trim().slice(0, 12000);
  product.size = String(product.size || '').trim().slice(0, 120);
  product.price = Number(product.price);

  if (!product.name) fail('Enter a product name.');
  if (!product.short) fail('Enter a short product description.');
  if (!product.description) fail('Enter a full product description.');
  if (!product.size) fail('Enter the product pack size or quantity.');
  if (!Number.isFinite(product.price) || product.price < 0) fail('Enter a valid product price.');

  const images = Array.isArray(product.images) ? product.images : [];
  if (images.length > MAX_IMAGES) fail(`A product can have up to ${MAX_IMAGES} images in its gallery.`);
  const uniqueImages = [...new Set(images.map(value => String(value || '').trim()).filter(Boolean))];
  for (const image of uniqueImages) {
    if (image.length > 4096) fail('One of the product image URLs is too long.');
    let parsed;
    try { parsed = new URL(image); } catch { fail('One of the product image URLs is invalid.'); }
    if (parsed.protocol !== 'https:') fail('Every custom image URL must start with https://.');
  }
  product.images = uniqueImages;
  product.imageUrl = uniqueImages[0] || '';
  product.useRepositoryImages = product.useRepositoryImages === true || uniqueImages.length === 0;

  if (product.variants !== undefined && !Array.isArray(product.variants)) fail('Size variants must be a list.');
  if (product.imageVariants !== undefined && (!product.imageVariants || typeof product.imageVariants !== 'object' || Array.isArray(product.imageVariants))) {
    fail('Colour variant images must be an object.');
  }
  if (!Array.isArray(product.highlights)) product.highlights = [];
  if (!Array.isArray(product.contains)) product.contains = [];
  product.stock = Math.max(0, Math.floor(Number(product.stock) || 0));
  product.lowStockThreshold = Math.max(0, Math.floor(Number(product.lowStockThreshold) || 0));
  product.active = product.active !== false;
  product.trackInventory = product.trackInventory === true;
  product.outOfStock = product.outOfStock === true;

  const byteLength = Buffer.byteLength(JSON.stringify(product), 'utf8');
  if (byteLength > MAX_PRODUCT_BYTES) fail('This product record is too large to save. Reduce the amount of product detail or the number of gallery images.', 413);
  return product;
}

export default async request => {
  if (request.method === 'OPTIONS') return json({}, 204);
  if (request.method !== 'POST') return methodNotAllowed();

  try {
    await verifyBearer(request, true);
    const input = await readJson(request);
    const product = cleanProduct(input?.product);
    const originalSlug = input?.originalSlug ? validateSlug(input.originalSlug, 'Original product') : '';
    const { db, FieldValue } = getAdminServices();
    const destinationRef = db.collection('products').doc(product.slug);
    const now = FieldValue.serverTimestamp();

    await db.runTransaction(async transaction => {
      if (originalSlug && originalSlug !== product.slug) {
        const sourceRef = db.collection('products').doc(originalSlug);
        const [sourceSnapshot, destinationSnapshot] = await Promise.all([
          transaction.get(sourceRef),
          transaction.get(destinationRef)
        ]);
        if (!sourceSnapshot.exists) {
          // A retry after a lost network response should acknowledge the first
          // successful rename instead of making the admin create it again.
          if (destinationSnapshot.exists && isSameSavedProduct(destinationSnapshot.data(), product)) return;
          fail('The product being edited no longer exists. Refresh the product list and try again.', 404);
        }
        if (destinationSnapshot.exists) fail('That product slug is already in use. Choose a different slug.', 409);
        const existing = sourceSnapshot.data() || {};
        transaction.set(destinationRef, {
          ...product,
          createdAt: existing.createdAt || now,
          updatedAt: now
        });
        transaction.delete(sourceRef);
        return;
      }

      if (originalSlug) {
        const existingSnapshot = await transaction.get(destinationRef);
        if (!existingSnapshot.exists) fail('The product being edited no longer exists. Refresh the product list and try again.', 404);
        transaction.set(destinationRef, {
          ...product,
          createdAt: existingSnapshot.data()?.createdAt || now,
          updatedAt: now
        }, { merge: true });
        return;
      }

      const existingSnapshot = await transaction.get(destinationRef);
      if (existingSnapshot.exists) {
        // Make a retry safe if the database committed but the browser lost the
        // response before it could tell the admin that the save had completed.
        if (isSameSavedProduct(existingSnapshot.data(), product)) return;
        fail('That product slug is already in use. Choose a different slug.', 409);
      }
      transaction.set(destinationRef, {
        ...product,
        createdAt: now,
        updatedAt: now
      });
    });

    return json({ ok: true, slug: product.slug });
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    const message = String(error?.message || 'The product could not be saved. Please try again.').slice(0, 500);
    if (status >= 500) console.error('product-save:', error);
    return json({ error: message, ...(error?.code ? { code: String(error.code) } : {}) }, status);
  }
};
