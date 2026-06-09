
let dictionary = null;

self.onmessage = function(e) {
  const { type, data } = e.data;

  if (type === 'init') {
    dictionary = data.dictionary;
    return;
  }

  if (type === 'process') {
    const { blocks, minY, maxY, mode, chunkId, dictionary: msgDict } = data;
    if (msgDict) dictionary = msgDict;
    
    console.log(`[Worker] Processing chunk ${chunkId}, blocks: ${blocks ? blocks.length / 5 : 0}, dictionary ready: ${!!(dictionary && dictionary.blocks)}`);
    
    const op = { positions: [], texIndices: [], count: 0 };
    const tr = { positions: [], texIndices: [], count: 0 };

    if (!dictionary || !dictionary.blocks) {
      self.postMessage({ type: 'result', chunkId, opaqueData: op, transData: tr });
      return;
    }

    for (let i = 0; i < blocks.length; i += 5) {
      const x = blocks[i], y = blocks[i + 1], z = blocks[i + 2], id = blocks[i + 3], faces = blocks[i + 4];
      if (y < minY || y > maxY) continue;

      const info = dictionary.blocks[id];
      if (!info) continue;

      const isTrans = info.tr || false;
      const target = isTrans ? tr : op;
      const texIdx = info.t;

      if (mode === "2d") {
        target.positions.push(x, y, z, -Math.PI/2, 0, 0);
        target.texIndices.push(texIdx);
        target.count++;
      } else {
        if (faces & 1) { target.positions.push(x, y + 0.5, z, -Math.PI/2, 0, 0); target.texIndices.push(texIdx); target.count++; }
        if (faces & 2) { target.positions.push(x, y - 0.5, z, Math.PI/2, 0, 0); target.texIndices.push(texIdx); target.count++; }
        if (faces & 4) { target.positions.push(x, y, z - 0.5, 0, Math.PI, 0); target.texIndices.push(texIdx); target.count++; }
        if (faces & 8) { target.positions.push(x, y, z + 0.5, 0, 0, 0); target.texIndices.push(texIdx); target.count++; }
        if (faces & 16) { target.positions.push(x + 0.5, y, z, 0, Math.PI/2, 0); target.texIndices.push(texIdx); target.count++; }
        if (faces & 32) { target.positions.push(x - 0.5, y, z, 0, -Math.PI/2, 0); target.texIndices.push(texIdx); target.count++; }
      }
    }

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
