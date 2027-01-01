const fs = require('fs');
const zlib = require('zlib');
const { Writable } = require('stream');
const { pipeline } = require('stream/promises');

const BLOCK = 512;

/**
 * Walks the entries of a tar stream, to tell whether it reached the two empty
 * blocks tar writes last. A tar killed half-way leaves a gzip that reads to its
 * end without them, so decompressing alone proves nothing.
 */
function tarWalker() {
  let header = Buffer.alloc(0);
  let skip = 0;
  let emptyBlocks = 0;
  const walker = new Writable({
    write(chunk, encoding, callback) {
      let rest = chunk;
      while (rest.length && emptyBlocks < 2) {
        const take = Math.min(skip || BLOCK - header.length, rest.length);
        if (skip) {
          skip -= take;
        } else {
          header = Buffer.concat([header, rest.subarray(0, take)]);
        }
        rest = rest.subarray(take);
        if (header.length === BLOCK) {
          if (header.every((byte) => byte === 0)) {
            emptyBlocks += 1;
          } else {
            emptyBlocks = 0;
            const size = header.subarray(124, 136);
            // Octal text, or a binary number for an entry of 8 GiB or more.
            // eslint-disable-next-line no-bitwise
            const bytes = size[0] & 0x80
              ? size.subarray(1).reduce((total, byte) => (total * 256) + byte, 0)
              : parseInt(size.toString('ascii').replace(/\0.*$/, '').trim() || '0', 8);
            if (!Number.isFinite(bytes)) {
              callback(new Error('Not a tar archive'));
              return;
            }
            skip = Math.ceil(bytes / BLOCK) * BLOCK;
          }
          header = Buffer.alloc(0);
        }
      }
      callback();
    },
  });
  walker.isComplete = () => emptyBlocks >= 2;
  return walker;
}

/** Throws unless the file is a whole .tar.gz. */
async function assertCompleteTarGz(filePath) {
  const walker = tarWalker();
  try {
    await pipeline(fs.createReadStream(filePath), zlib.createGunzip(), walker);
  } catch (error) {
    throw new Error(`The archive is not complete: ${error.message}`);
  }
  if (!walker.isComplete()) throw new Error('The archive is not complete: it stops before the end of the tar');
}

module.exports = { assertCompleteTarGz };
