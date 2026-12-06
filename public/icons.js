const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const sourceImage = path.join(__dirname, '..', 'icono-origen.png'); // Cambia esto por la ruta de tu PNG
const outDir = path.join(__dirname, '..', 'public', 'icons');

async function buildIcons() {
  if (!fs.existsSync(sourceImage)) {
    console.error('No se encuentra la imagen origen:', sourceImage);
    process.exit(1);
  }

  fs.mkdirSync(outDir, { recursive: true });

  await sharp(sourceImage)
    .resize(192, 192, { fit: 'contain', background: { r: 15, g: 15, b: 18, alpha: 1 } })
    .png()
    .toFile(path.join(outDir, 'icon-192.png'));

  await sharp(sourceImage)
    .resize(512, 512, { fit: 'contain', background: { r: 15, g: 15, b: 18, alpha: 1 } })
    .png()
    .toFile(path.join(outDir, 'icon-512.png'));

  console.log('Iconos 192x192 y 512x512 generados en public/icons/');
}

buildIcons().catch(err => {
  console.error(err);
  process.exit(1);
});
