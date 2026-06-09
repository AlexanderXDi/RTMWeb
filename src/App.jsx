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
  const [viewMode, setViewMode] = useState("3d")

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
  const [atlasVersion, setAtlasVersion] = useState(0)
  const lastUpdate = useRef(0)
  const apiBase = window.location.port === '5173' ? 'http://localhost:8080' : '';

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

  // Батчинг обновлений чанков (раз в 200мс)
  useEffect(() => {
    const timer = setInterval(() => {
      const keys = Object.keys(chunkQueue.current);
      if (keys.length > 0) {
        // Активируем не более 2 чанков за раз для плавности
        const toActivateCount = Math.min(2, keys.length);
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
    }, 200);
    return () => clearInterval(timer);
  }, []);

  const updateData = async () => {
    try {
      const statusData = await fetchAPI("/api/status", 10000)
      setIsOnline(true)
      setIsWorldLoaded(statusData.world_loaded)
      if (statusData.max_render_distance) setMaxRenderDistance(statusData.max_render_distance);
      
      if (statusData.atlas_v !== undefined && statusData.atlas_v !== atlasVersion) {
          setAtlasVersion(statusData.atlas_v);
          const dict = await fetchAPI("/api/map/dictionary", 15000);
          if (dict && dict.blocks) setDictionary(dict);
      }

      if (statusData.world_loaded) {
        if (!dictionary || !dictionary.blocks) {
          const dict = await fetchAPI("/api/map/dictionary", 15000);
          if (dict && dict.blocks) setDictionary(dict);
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
                  const key = `${p.dimension}_${cx + dx}_${cz + dz}_${viewMode}`;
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

            // Выгрузка старых чанков
            if (pData.length > 0) {
              setActiveChunks(prev => {
                  const next = { ...prev };
                  let changed = false;
                  Object.keys(prev).forEach(key => {
                      if (!requiredKeys.has(key) && !chunkQueue.current[key]) {
                          delete next[key];
                          changed = true;
                      }
                  });
                  if (changed) activeChunksRef.current = next;
                  return changed ? next : prev;
              });
            }

            // Загрузка новых
            requiredArr.forEach(req => {
              const cached = chunkCache.current.get(req.key);
              if (!cached) {
                // Ограничиваем параллельные запросы до 5
                if (activeFetchCount.current < 5) loadChunk(req.dim, req.x, req.z);
              } else if (!cached.loading && !cached.error && !activeChunksRef.current[req.key] && !chunkQueue.current[req.key]) {
                chunkQueue.current[req.key] = cached;
              }
            });

            // LRU Cleanup
            if (chunkCache.current.size > 300) {
              for (const [key] of chunkCache.current) {
                if (!requiredKeys.has(key)) chunkCache.current.delete(key);
                if (chunkCache.current.size <= 200) break;
              }
            }
        }
      }
    } catch (e) {
      setIsOnline(false);
      setIsWorldLoaded(false);
    }
  }

  const loadChunk = async (dim, x, z) => {
    const key = `${dim}_${x}_${z}_${viewMode}`;
    if (chunkCache.current.has(key)) return;
    console.log(`[App] Requesting chunk: ${key}`);
    chunkCache.current.set(key, { loading: true });
    activeFetchCount.current++;
    setLoading(true);

    try {
      const data = await fetchAPI(`/api/map/chunk?dim=${encodeURIComponent(dim)}&x=${x}&z=${z}&mode=${viewMode}`, 45000);
      if (data && data.blocks) {
        console.log(`[App] Received chunk data: ${key}, blocks: ${data.blocks.length / 5}`);
        chunkCache.current.set(key, data);
        chunkQueue.current[key] = data;
      } else {
        console.warn(`[App] Invalid chunk data received for ${key}:`, data);
        chunkCache.current.set(key, { error: true });
      }
    } catch (e) {
      console.error(`[App] Failed to load chunk ${key}:`, e);
      chunkCache.current.delete(key);
    } finally {
      activeFetchCount.current--;
      if (activeFetchCount.current === 0) setLoading(false);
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

  useEffect(() => {
    updateData();
    const i = setInterval(updateData, 3000); // Опрашиваем чуть реже (3сек)
    return () => clearInterval(i);
  }, [apiKey, viewMode]);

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
