'use strict';

const fs = require('node:fs');
const path = require('node:path');

class TriggerPriceShadowStore {
  constructor(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
      throw new Error('A trigger-shadow file path is required.');
    }
    this.filePath = path.resolve(filePath);
  }

  load() {
    try {
      return JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Error(`Could not read trigger-shadow state: ${error.message}`);
    }
  }

  async save(state) {
    const directory = path.dirname(this.filePath);
    await fs.promises.mkdir(directory, { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.tmp`;
    await fs.promises.writeFile(temporaryPath, JSON.stringify(state), { mode: 0o600 });
    await fs.promises.rename(temporaryPath, this.filePath);
  }
}

module.exports = TriggerPriceShadowStore;
