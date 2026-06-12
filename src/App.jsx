import { useState, useEffect, useRef } from "react"
import "./App.css"
import MapView from "./MapView"

function App() {
  const [players, setPlayers] = useState([])
  const [isOnline, setIsOnline] = useState(false)
  const [isWorldLoaded, setIsWorldLoaded] = useState(false)     
  const [maxRenderDistance, setMaxRenderDistance] = useState(10)
  const [activeChunks, setActiveChunks] = useState({})
  const [dictionary, setDictionary] = useState(null)
  const [viewMode, setViewMode] = useState("2d")
  const [optimizationMode, setOptimizationMode] = useState(localStorage.getItem('rtm_optimization_mode') || 'surface_20')

  const updateOptimizationMode = (val) => {
    setOptimizationMode(val);
    localStorage.setItem('rtm_optimization_mode', val);
  }

  const getBackendMode = () => {
    if (viewMode === '2d') return '2d';
    return optimizationMode === 'full' ? '3d_full' : '3d_surface_20';
  }

  const [minY, setMinY] = useState(parseInt(localStorage.getItem('rtm_min_y')) || -64)
  const [maxY, setMaxHeight] = useState(parseInt(localStorage.getItem('rtm_max_y')) || 320)
  const [apiKey, setApiKey] = useState(localStorage.getItem('rtm_api_key') || '')

  const [panels, setPanels] = useState({ settings: true, inspector: false, players: true })
  const [inspectPos, setInspectPos] = useState({ x: 0, y: 64, z: 0 })
  const [inspectedBlock, setInspectedBlock] = useState(null)
  const [loading, setLoading] = useState(false)

  const activeFetchCount = useRef(0)
  const chunkQueue = useRef({})
  const chunkCache = useRef(new Map())
  const activeChunksRef = useRef({}) 
  const downloadQueue = useRef([])
  const [atlasVersion, setAtlasVersion] = useState(0)
  const lastUpdate = useRef(0)
  const apiBase = window.location.port !== '8080' ? 'http://localhost:8080' : '';

  // Дебаунс для фильтров высоты
  const [debouncedY, setDebouncedY] = useState({ min: minY, max: maxY });
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedY({ min: minY, max: maxY });
    }, 150);
    return () => clearTimeout(t);
  }, [minY, maxY]);

  const togglePanel = (name) => setPanels(prev => ({ ...prev, [name]: !prev[name] }))

  const updateApiKey = (val) => {
    setApiKey(val);
    localStorage.setItem('rtm_api_key', val);
  }

  const updateMinY = (val) => {
    const v = parseInt(val);
    setMinY(v);
    localStorage.setItem('rtm_min_y', v);
  }

  const updateMaxY = (val) => {
    const v = parseInt(val);
    setMaxHeight(v);
    localStorage.setItem('rtm_max_y', v);
  }

  const fetchAPI = async (url, timeout = 15000) => {
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers['X-API-Key'] = apiKey;
    const controller = new AbortController();
    const id = setTimeout(() => controller.abort(), timeout);
    try {
        const res = await fetch(apiBase + url, { headers, signal: controller.signal });
        clearTimeout(id);
        if (!res.ok) throw new Error("Status: " + res.status);
        return res.json();
    } catch (e) {
        clearTimeout(id);
        throw e;
    }
  }

  // Батчинг обновлений чанков (раз в 30мс)
  useEffect(() => {
    const timer = setInterval(() => {
      const keys = Object.keys(chunkQueue.current);
      if (keys.length > 0) {
        // Активируем не более 20 чанков за раз для плавности
        const toActivateCount = Math.min(20, keys.length);
        const nextBatch = {};
        for(let i=0; i<toActivateCount; i++) {
          const k = keys[i];
          nextBatch[k] = chunkQueue.current[k];
          delete chunkQueue.current[k];
        }

        setActiveChunks(prev => {
           const next = { ...prev, ...nextBatch };
           activeChunksRef.current = next;
           return next;
         });
      }
    }, 30);
    return () => clearInterval(timer);
  }, []);

  const processDownloadQueue = () => {
    if (downloadQueue.current.length === 0 || activeFetchCount.current >= 4) return;
    
    // Сначала отфильтруем из очереди те чанки, которые уже есть в кэше (загружены или загружаются)
    downloadQueue.current = downloadQueue.current.filter(req => !chunkCache.current.has(req.key));
    if (downloadQueue.current.length === 0) return;

    while (activeFetchCount.current < 4 && downloadQueue.current.length > 0) {
      const first = downloadQueue.current[0];
      const targetDim = first.dim;
      
      const batchToLoad = [];
      const remaining = [];
      
      for (const req of downloadQueue.current) {
        if (req.dim === targetDim && batchToLoad.length < 32) {
          batchToLoad.push(req);
        } else {
          remaining.push(req);
        }
      }
      
      downloadQueue.current = remaining;
      
      if (batchToLoad.length > 0) {
        loadChunksBatch(batchToLoad);
      }
    }
  };

  const updateData = async () => {
    try {
      const statusData = await fetchAPI("/api/status", 10000)
      setIsOnline(true)
      setIsWorldLoaded(statusData.world_loaded)
      if (statusData.max_render_distance) setMaxRenderDistance(statusData.max_render_distance);
      
      let currentDict = dictionary;

      if (statusData.atlas_v !== undefined && statusData.atlas_v !== atlasVersion) {
          setAtlasVersion(statusData.atlas_v);
          const dict = await fetchAPI("/api/map/dictionary", 15000);
          if (dict && dict.blocks) {
              setDictionary(dict);
              currentDict = dict;
          }
      }

      if (statusData.world_loaded) {
        const isDictEmpty = !currentDict || !currentDict.blocks || Object.keys(currentDict.blocks).length <= 2;
        if (isDictEmpty) {
          const dict = await fetchAPI("/api/map/dictionary", 15000);
          if (dict && dict.blocks) {
              setDictionary(dict);
              currentDict = dict;
          }
        }

        const pData = await fetchAPI("/api/players", 5000)
        setPlayers(pData)

        const now = Date.now();
        if (now - lastUpdate.current > 2000) {
            lastUpdate.current = now;
            const requiredKeys = new Set();
            const requiredArr = [];

            pData.forEach(p => {
              const cx = Math.floor(p.x / 16);
              const cz = Math.floor(p.z / 16);
              const radius = Math.min(p.view_distance || 2, maxRenderDistance);
              for(let dx = -radius; dx <= radius; dx++) {
                for(let dz = -radius; dz <= radius; dz++) {
                  const key = `${p.dimension}_${cx + dx}_${cz + dz}_${getBackendMode()}`;
                  requiredKeys.add(key);
                  requiredArr.push({ x: cx + dx, z: cz + dz, dim: p.dimension, key });
                }
              }
            });

            if (pData.length > 0) {
              requiredArr.sort((a, b) => {
                let minDistA = Infinity;
                let minDistB = Infinity;
                pData.forEach(p => {
                  const cx = Math.floor(p.x / 16);
                  const cz = Math.floor(p.z / 16);
                  const distA = Math.pow(a.x - cx, 2) + Math.pow(a.z - cz, 2);
                  const distB = Math.pow(b.x - cx, 2) + Math.pow(b.z - cz, 2);
                  if (distA < minDistA) minDistA = distA;
                  if (distB < minDistB) minDistB = distB;
                });
                return minDistA - minDistB;
              });
            }

            // LRU вытеснение чанков на сцене (если превышает лимит)
            const limit = viewMode === "2d" ? 10000 : 1500;
            const targetLimit = viewMode === "2d" ? 7000 : 1000;
            setActiveChunks(prev => {
              const keys = Object.keys(prev);
              if (keys.length > limit && pData.length > 0) {
                const sorted = keys.map(k => {
                  const parts = k.split('_');
                  const dim = parts[0];
                  const cx = parseInt(parts[1]);
                  const cz = parseInt(parts[2]);
                  
                  let minDist = Infinity;
                  pData.forEach(p => {
                    if (p.dimension === dim) {
                      const px = Math.floor(p.x / 16);
                      const pz = Math.floor(p.z / 16);
                      const dist = Math.pow(cx - px, 2) + Math.pow(cz - pz, 2);
                      if (dist < minDist) minDist = dist;
                    }
                  });
                  return { key: k, dist: minDist };
                });
                
                sorted.sort((a, b) => b.dist - a.dist);
                
                const next = { ...prev };
                let changed = false;
                const toRemoveCount = keys.length - targetLimit;
                for (let i = 0; i < toRemoveCount; i++) {
                  const k = sorted[i].key;
                  if (!requiredKeys.has(k)) {
                    delete next[k];
                    changed = true;
                  }
                }
                if (changed) {
                  activeChunksRef.current = next;
                  return next;
                }
              }
              return prev;
            });

            // Очищаем из очереди загрузки чанки, которые вышли за пределы текущей области видимости
            downloadQueue.current = downloadQueue.current.filter(req => requiredKeys.has(req.key));

            // Загрузка новых через очередь
            requiredArr.forEach(req => {
              const cached = chunkCache.current.get(req.key);
              if (!cached) {
                if (!downloadQueue.current.some(q => q.key === req.key)) {
                  downloadQueue.current.push(req);
                }
              } else if (!cached.loading && !cached.error && !activeChunksRef.current[req.key] && !chunkQueue.current[req.key]) {
                chunkQueue.current[req.key] = cached;
              }
            });

            processDownloadQueue();

            // LRU Cleanup
            const cacheLimit = viewMode === "2d" ? 10000 : 1000;
            const cacheTarget = viewMode === "2d" ? 7000 : 700;
            if (chunkCache.current.size > cacheLimit) {
              for (const [key] of chunkCache.current) {
                if (!requiredKeys.has(key)) chunkCache.current.delete(key);
                if (chunkCache.current.size <= cacheTarget) break;
              }
            }
        }
      }
    } catch (e) {
      setIsOnline(false);
      setIsWorldLoaded(false);
    }
  }

  const loadChunksBatch = async (chunksToLoad) => {
    if (chunksToLoad.length === 0) return;
    const dim = chunksToLoad[0].dim;
    console.log(`[App] Requesting binary batch of ${chunksToLoad.length} chunks`);
    chunksToLoad.forEach(req => {
      chunkCache.current.set(req.key, { loading: true });
    });
    activeFetchCount.current++;
    setLoading(true);

    const payload = {
      dim: dim,
      mode: getBackendMode(),
      chunks: chunksToLoad.map(c => ({ x: c.x, z: c.z }))
    };

    try {
      const headers = { 'Content-Type': 'application/json' };
      if (apiKey) headers['X-API-Key'] = apiKey;
      
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 45000);
      
      const res = await fetch(apiBase + "/api/map/chunks", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      clearTimeout(timeoutId);
      
      if (!res.ok) throw new Error("Status: " + res.status);
      const arrayBuffer = await res.arrayBuffer();
      const view = new DataView(arrayBuffer);
      
      let offset = 0;
      const chunksCount = view.getInt32(offset, true);
      offset += 4;

      const receivedChunks = new Map();
      const is2d = viewMode === "2d";

      if (is2d) {
        for (let i = 0; i < chunksCount; i++) {
          const cx = view.getInt32(offset, true);
          offset += 4;
          const cz = view.getInt32(offset, true);
          offset += 4;
          const pngLength = view.getInt32(offset, true);
          offset += 4;

          const pngBytes = new Uint8Array(arrayBuffer, offset, pngLength);
          offset += pngLength;

          const blob = new Blob([pngBytes], { type: 'image/png' });
          const tileUrl = URL.createObjectURL(blob);

          receivedChunks.set(`${cx}_${cz}`, { x: cx, z: cz, tileUrl });
        }
      } else {
        for (let i = 0; i < chunksCount; i++) {
          const cx = view.getInt32(offset, true);
          offset += 4;
          const cz = view.getInt32(offset, true);
          offset += 4;
          const blocksCount = view.getInt32(offset, true);
          offset += 4;

          const blocksArray = new Int32Array(blocksCount * 5);
          let ptr = 0;

          for (let j = 0; j < blocksCount; j++) {
            const bx = view.getUint8(offset);
            offset += 1;
            const by = view.getInt16(offset, true);
            offset += 2;
            const bz = view.getUint8(offset);
            offset += 1;
            const bid = view.getUint16(offset, true);
            offset += 2;
            const bfaces = view.getUint16(offset, true);
            offset += 2;

            blocksArray[ptr++] = bx;
            blocksArray[ptr++] = by;
            blocksArray[ptr++] = bz;
            blocksArray[ptr++] = bid;
            blocksArray[ptr++] = bfaces;
          }

          receivedChunks.set(`${cx}_${cz}`, { x: cx, z: cz, blocks: blocksArray });
        }
      }

      chunksToLoad.forEach(req => {
        const match = receivedChunks.get(`${req.x}_${req.z}`);
        if (match) {
          if (is2d) {
            console.log(`[App] Received 2D tile for ${req.key}`);
            chunkCache.current.set(req.key, match);
            chunkQueue.current[req.key] = match;
          } else {
            console.log(`[App] Received binary chunk data for ${req.key}, blocks: ${match.blocks.length / 5}`);
            chunkCache.current.set(req.key, match);
            chunkQueue.current[req.key] = match;
          }
        } else {
          console.warn(`[App] Missing chunk in binary response for ${req.key}`);
          chunkCache.current.delete(req.key);
        }
      });
    } catch (e) {
      console.error(`[App] Failed to load chunks batch:`, e);
      chunksToLoad.forEach(req => {
        chunkCache.current.delete(req.key);
      });
    } finally {
      activeFetchCount.current--;
      if (activeFetchCount.current === 0) setLoading(false);
      processDownloadQueue();
    }
  }

  const loadChunk = async (dim, x, z) => {
    const key = `${dim}_${x}_${z}_${getBackendMode()}`;
    if (chunkCache.current.has(key)) return;
    console.log(`[App] Requesting chunk: ${key}`);
    chunkCache.current.set(key, { loading: true });
    activeFetchCount.current++;
    setLoading(true);

    try {
      const data = await fetchAPI(`/api/map/chunk?dim=${encodeURIComponent(dim)}&x=${x}&z=${z}&mode=${getBackendMode()}`, 45000);
      if (data && data.blocks) {
        console.log(`[App] Received chunk data: ${key}, blocks: ${data.blocks.length / 5}`);
        chunkCache.current.set(key, data);
        chunkQueue.current[key] = data;
      } else {
        console.warn(`[App] Invalid chunk data received for ${key}:`, data);
        chunkCache.current.delete(key);
      }
    } catch (e) {
      console.error(`[App] Failed to load chunk ${key}:`, e);
      chunkCache.current.delete(key);
    } finally {
      activeFetchCount.current--;
      if (activeFetchCount.current === 0) setLoading(false);
      processDownloadQueue();
    }
  }

  const inspectBlock = async () => {
    setLoading(true)
    try {
      const dim = players.length > 0 ? players[0].dimension : "minecraft:overworld";
      const data = await fetchAPI(`/api/map/block?dim=${encodeURIComponent(dim)}&x=${inspectPos.x}&y=${inspectPos.y}&z=${inspectPos.z}`, 5000);
      setInspectedBlock(data);
    } catch (e) {
      alert("Error: " + e.message);
    } finally {
      setLoading(false)
    }
  }

  const updateDataRef = useRef(updateData);
  useEffect(() => {
    updateDataRef.current = updateData;
  }, [updateData]);

  // Сброс сцены и очередей при смене viewMode (2D/3D) или optimizationMode
  useEffect(() => {
    console.log(`[App] viewMode or optimizationMode changed. Resetting queues and active chunks.`);
    downloadQueue.current = [];
    chunkQueue.current = {};
    chunkCache.current.clear();
    setActiveChunks({});
    activeChunksRef.current = {};
  }, [viewMode, optimizationMode]);

  // Сброс сцены и очередей при переходе игрока в другое измерение
  const lastDimRef = useRef(null);
  useEffect(() => {
    if (players.length > 0) {
      const currentDim = players[0].dimension;
      if (lastDimRef.current && lastDimRef.current !== currentDim) {
        console.log(`[App] Dimension changed from ${lastDimRef.current} to ${currentDim}. Resetting active chunks.`);
        downloadQueue.current = [];
        chunkQueue.current = {};
        chunkCache.current.clear();
        setActiveChunks({});
        activeChunksRef.current = {};
      }
      lastDimRef.current = currentDim;
    }
  }, [players]);

  useEffect(() => {
    updateDataRef.current();
    const i = setInterval(() => {
      updateDataRef.current();
    }, 3000);
    return () => clearInterval(i);
  }, [apiKey, viewMode, optimizationMode]);

  return (
    <>
      <div className="sidebar-area">
        <aside className="sidebar">
          <div className="brand">
            <h1 style={{ fontWeight: "normal" }}>RealTimeMap</h1>
            <div style={{fontSize: "0.6rem", textAlign: "center", marginBottom: "10px", display: "flex", justifyContent: "center", gap: "10px"}}>
              <span style={{color: isOnline ? "#4caf50" : "#f44336"}}>● {isOnline ? "ONLINE" : "OFFLINE"}</span>
              <span style={{color: isWorldLoaded ? "#4caf50" : "#ff9800"}}>● {isWorldLoaded ? "WORLD" : "MENU"}</span>
              {loading && <span style={{color: "#2196f3"}}>● SYNC</span>}
            </div>
          </div>

          <div className="panel">
            <div className="panel-header" onClick={() => togglePanel('settings')} style={{ fontWeight: "normal" }}>
              <span>⚙️ Settings</span>
              <span>{panels.settings ? '▼' : '▶'}</span>
            </div>
            {panels.settings && (
              <div className="panel-content">
                <div className="menu-section">
                  <label style={{ fontWeight: "normal" }}>Security Key</label>
                  <input type="password" placeholder="API Key..." className="coord-input" value={apiKey} onChange={e => updateApiKey(e.target.value)} />
                </div>
                <div className="menu-section">
                  <label style={{ fontWeight: "normal" }}>Mode</label>
                  <div className="nav-list">
                    <button onClick={() => {
                      chunkCache.current.clear();
                      setActiveChunks({});
                      activeChunksRef.current = {};
                      setViewMode("2d");
                    }} className={viewMode === "2d" ? "nav-btn active" : "nav-btn"}>2D Flat</button>
                    <button onClick={() => {
                      chunkCache.current.clear();
                      setActiveChunks({});
                      activeChunksRef.current = {};
                      setViewMode("3d");
                    }} className={viewMode === "3d" ? "nav-btn active" : "nav-btn"}>3D Isometric</button>
                  </div>
                </div>
                {viewMode === "3d" && (
                  <div className="menu-section">
                    <label style={{ fontWeight: "normal" }}>3D Detail</label>
                    <div className="nav-list">
                      <button onClick={() => updateOptimizationMode("surface_20")} className={optimizationMode === "surface_20" ? "nav-btn active" : "nav-btn"}>Surface + 20 Blocks (Fast)</button>
                      <button onClick={() => updateOptimizationMode("full")} className={optimizationMode === "full" ? "nav-btn active" : "nav-btn"}>Full Caves (Slow)</button>
                    </div>
                  </div>
                )}
                <div className="menu-section">
                  <label style={{ fontWeight: "normal" }}>Height Filter (Y)</label>
                  <div className="range-controls">
                    <div className="range-item">
                      <span>Min: {minY}</span>
                      <input type="range" min="-64" max="320" value={minY} onChange={e => updateMinY(e.target.value)} />
                    </div>
                    <div className="range-item">
                      <span>Max: {maxY}</span>
                      <input type="range" min="-64" max="320" value={maxY} onChange={e => updateMaxY(e.target.value)} />
                    </div>
                  </div>
                </div>
                <button className="nav-btn" style={{textAlign: "center", background: "#222"}} onClick={() => {
                   chunkCache.current.clear();
                   setActiveChunks({});
                   activeChunksRef.current = {};
                   updateData();
                }}>🔄 Force Reload</button>
              </div>
            )}
          </div>

          <div className="panel">
            <div className="panel-header" onClick={() => togglePanel('inspector')} style={{ fontWeight: "normal" }}>
              <span>🔍 Block Inspector</span>
              <span>{panels.inspector ? '▼' : '▶'}</span>
            </div>
            {panels.inspector && (
              <div className="panel-content">
                <div className="menu-section">
                   <label style={{ fontWeight: "normal" }}>Coordinates</label>
                   <div className="coord-inputs">
                     <input type="number" className="coord-input" placeholder="X" value={inspectPos.x} onChange={e => setInspectPos({...inspectPos, x: parseInt(e.target.value)||0})} />
                     <input type="number" className="coord-input" placeholder="Y" value={inspectPos.y} onChange={e => setInspectPos({...inspectPos, y: parseInt(e.target.value)||0})} />
                     <input type="number" className="coord-input" placeholder="Z" value={inspectPos.z} onChange={e => setInspectPos({...inspectPos, z: parseInt(e.target.value)||0})} />
                   </div>
                </div>
                <button className="nav-btn active" style={{textAlign: "center"}} onClick={inspectBlock}>GET BLOCK</button>
                {inspectedBlock && (
                  <div className="player-card" style={{marginTop: "5px", borderColor: "#2196f3"}}>
                    <div className="p-name" style={{color: "#2196f3"}}>{inspectedBlock.id.split(':').pop()}</div>
                    <div className="p-coord">At {inspectedBlock.x} {inspectedBlock.y} {inspectedBlock.z}</div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div className="panel" style={{marginTop: "10px"}}>
            <div className="panel-header" onClick={() => togglePanel('players')} style={{ fontWeight: "normal" }}>
              <span>👥 Players ({players.length})</span>
              <span>{panels.players ? '▼' : '▶'}</span>
            </div>
            {panels.players && (
              <div className="panel-content">
                <div className="player-list">
                  {players.map(p => (
                    <div key={p.uuid} className="player-card">
                       <div className="p-name">{p.name}</div>
                       <div className="p-coord">{Math.round(p.x)} {Math.round(p.y)} {Math.round(p.z)}</div>
                    </div>
                  ))}
                  {players.length === 0 && <div style={{fontSize: "0.7rem", color: "#555", textAlign: "center"}}>No players online</div>}
                </div>
              </div>
            )}
          </div>
        </aside>
      </div>

      <div className="map-viewport">
        <MapView chunks={activeChunks} dictionary={dictionary} inspectedBlock={inspectedBlock} mode={viewMode} minY={debouncedY.min} maxY={debouncedY.max} players={players} atlasVersion={atlasVersion} />
      </div>
    </>
  )
}

export default App
