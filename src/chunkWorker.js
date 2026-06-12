let dictionary = null;

const log = (level, ...args) => {
  const message = args.map(arg => {
    if (typeof arg === 'object') {
      try {
        return JSON.stringify(arg);
      } catch (e) {
        return String(arg);
      }
    }
    return String(arg);
  }).join(' ');
  self.postMessage({ type: 'log', level: level, message: `[Worker] ${message}` });
};

self.onmessage = function(e) {
  const { type, data } = e.data;

  if (type === 'init') {
    dictionary = data.dictionary;
    log('info', 'Worker initialized with dictionary. Blocks count:', dictionary ? Object.keys(dictionary.blocks || {}).length : 0);
    return;
  }

  if (type === 'process') {
    const { blocks, minY, maxY, mode, chunkId, dictionary: msgDict } = data;
    if (msgDict) dictionary = msgDict;

    log('info', `Processing chunk ${chunkId}, blocks: ${blocks ? blocks.length / 5 : 0}, dictionary ready: ${!!(dictionary && dictionary.blocks)}`);

    const op = { positions: [], texIndices: [], count: 0 };
    const tr = { positions: [], texIndices: [], count: 0 };

    if (!dictionary || !dictionary.blocks) {
      log('warn', `Skipping chunk ${chunkId} due to missing dictionary.`);
      self.postMessage({ type: 'result', chunkId, opaqueData: op, transData: tr });
      return;
    }

    if (!blocks || blocks.length === 0) {
      log('warn', `No blocks to process in chunk ${chunkId}.`);
      self.postMessage({ type: 'result', chunkId, opaqueData: op, transData: tr });
      return;
    }

    let filteredCount = 0;
    let missingDictCount = 0;
    let opaqueCount = 0;
    let transCount = 0;

    for (let i = 0; i < blocks.length; i += 5) {
      const x = blocks[i], y = blocks[i + 1], z = blocks[i + 2], id = blocks[i + 3], faces = blocks[i + 4];
      
      if (y < minY || y > maxY) {
        filteredCount++;
        continue;
      }

      const info = dictionary.blocks[id];
      if (!info) {
        missingDictCount++;
        continue;
      }

      const isTrans = info.tr || false;
      const target = isTrans ? tr : op;
      const texIdx = info.t;

      if (isTrans) transCount++;
      else opaqueCount++;

      const shape = (faces >> 6) & 3; // 0 = FULL, 1 = BOTTOM_SLAB, 2 = TOP_SLAB
      const cleanFaces = faces & 63;

      if (mode === "2d") {
        let blockY = y;
        if (shape === 1) blockY = y - 0.25;
        else if (shape === 2) blockY = y + 0.25;
        target.positions.push(x, blockY, z, -Math.PI/2, 0, 0, 1, 1, 1);
        target.texIndices.push(texIdx);
        target.count++;
      } else {
        if (shape === 0) {
          // Full block
          if (cleanFaces & 1) { target.positions.push(x, y + 0.5, z, -Math.PI/2, 0, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 2) { target.positions.push(x, y - 0.5, z, Math.PI/2, 0, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 4) { target.positions.push(x, y, z - 0.5, 0, Math.PI, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 8) { target.positions.push(x, y, z + 0.5, 0, 0, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 16) { target.positions.push(x + 0.5, y, z, 0, Math.PI/2, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 32) { target.positions.push(x - 0.5, y, z, 0, -Math.PI/2, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
        } else if (shape === 1) {
          // Bottom slab
          if (cleanFaces & 1) { target.positions.push(x, y, z, -Math.PI/2, 0, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 2) { target.positions.push(x, y - 0.5, z, Math.PI/2, 0, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 4) { target.positions.push(x, y - 0.25, z - 0.5, 0, Math.PI, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 8) { target.positions.push(x, y - 0.25, z + 0.5, 0, 0, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 16) { target.positions.push(x + 0.5, y - 0.25, z, 0, Math.PI/2, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 32) { target.positions.push(x - 0.5, y - 0.25, z, 0, -Math.PI/2, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
        } else if (shape === 2) {
          // Top slab
          if (cleanFaces & 1) { target.positions.push(x, y + 0.5, z, -Math.PI/2, 0, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 2) { target.positions.push(x, y, z, Math.PI/2, 0, 0, 1, 1, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 4) { target.positions.push(x, y + 0.25, z - 0.5, 0, Math.PI, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 8) { target.positions.push(x, y + 0.25, z + 0.5, 0, 0, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 16) { target.positions.push(x + 0.5, y + 0.25, z, 0, Math.PI/2, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
          if (cleanFaces & 32) { target.positions.push(x - 0.5, y + 0.25, z, 0, -Math.PI/2, 0, 1, 0.5, 1); target.texIndices.push(texIdx); target.count++; }
        }
      }
    }

    log('info', `Chunk ${chunkId} done: OpaqueBlocks: ${opaqueCount}, TransBlocks: ${transCount}, OpaqueFaces: ${op.count}, TransFaces: ${tr.count}, FilteredY: ${filteredCount}, MissingDict: ${missingDictCount}`);

    const opPos = new Float32Array(op.positions);
    const opTex = new Float32Array(op.texIndices);
    const trPos = new Float32Array(tr.positions);
    const trTex = new Float32Array(tr.texIndices);

    self.postMessage({
      type: 'result',
      chunkId,
      opaqueData: { positions: opPos, texIndices: opTex, count: op.count },
      transData: { positions: trPos, texIndices: trTex, count: tr.count }
    }, [opPos.buffer, opTex.buffer, trPos.buffer, trTex.buffer]);
  }
};
