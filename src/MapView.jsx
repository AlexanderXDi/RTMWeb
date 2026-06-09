import React, { useRef, useMemo, useEffect, useState } from "react"
import { Canvas, useThree } from "@react-three/fiber"
import { OrbitControls, Stars, PerspectiveCamera, OrthographicCamera } from "@react-three/drei"
import * as THREE from "three"

const tempObject = new THREE.Object3D();
const sharedWorker = new Worker(new URL('./chunkWorker.js', import.meta.url));

sharedWorker.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'log') {
    const { level, message } = e.data;
    if (level === 'error') console.error(message);
    else if (level === 'warn') console.warn(message);
    else console.log(message);
  }
});

const createAtlasMaterial = (atlas, atlasSize, isTransparent) => {
  const mat = new THREE.MeshStandardMaterial({
    map: atlas,
    transparent: isTransparent,
    side: THREE.DoubleSide,
    alphaTest: isTransparent ? 0.05 : 0.5,
    metalness: 0,
    roughness: 1
  });

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uAtlasSize = { value: atlasSize };
    shader.vertexShader = `
      attribute float aTexIdx;
      varying float vTexIdx;
      ${shader.vertexShader}
    `.replace(
      `#include <uv_vertex>`,
      `#include <uv_vertex>\nvTexIdx = aTexIdx;`
    );

    shader.fragmentShader = `
      varying float vTexIdx;
      uniform float uAtlasSize;
      ${shader.fragmentShader}
    `.replace(
      `#include <map_fragment>`,
      `
      #ifdef USE_MAP
        float size = uAtlasSize;
        float u = mod(vTexIdx, size) / size;
        float v = 1.0 - (floor(vTexIdx / size) + 1.0) / size;
        vec2 customUv = vec2(u, v) + vMapUv / size;
        vec4 sampledColor = texture2D( map, customUv );
        diffuseColor *= sampledColor;
        if (diffuseColor.a < 0.1) discard;
      #endif
      `
    );
  };
  return mat;
};

const Chunk = React.memo(({ data, dictionary, mode, minY, maxY, avgY, atlas }) => {
  const meshRef = useRef();
  const transMeshRef = useRef();
  const [processedData, setProcessedData] = useState(null);
  const [geometries, setGeometries] = useState({ opaque: null, trans: null });
  const [materials, setMaterials] = useState(null);
  const chunkId = `${data.x}_${data.z}_${mode}`;

  useEffect(() => {
    const handleMessage = (e) => {
      if (e.data.type === 'result' && e.data.chunkId === chunkId) {
        console.log(`[MapView] Chunk ${chunkId} processed. Opaque count: ${e.data.opaqueData.count}, Trans count: ${e.data.transData.count}`);
        setProcessedData(e.data);
      }
    };
    sharedWorker.addEventListener('message', handleMessage);
    sharedWorker.postMessage({
      type: 'process',
      data: { blocks: data.blocks, minY, maxY, mode, chunkId, dictionary }
    });
    return () => sharedWorker.removeEventListener('message', handleMessage);
  }, [data.blocks, minY, maxY, mode, chunkId, dictionary]);

  const atlasSize = dictionary?.atlasSize || 32;

  // Manage materials with cleanup
  useEffect(() => {
    const opM = atlas 
      ? createAtlasMaterial(atlas, atlasSize, false) 
      : new THREE.MeshStandardMaterial({ color: 0x888888, side: THREE.DoubleSide, roughness: 1.0 });
    const trM = atlas 
      ? createAtlasMaterial(atlas, atlasSize, true) 
      : new THREE.MeshStandardMaterial({ color: 0x336699, transparent: true, opacity: 0.6, side: THREE.DoubleSide });
      
    setMaterials({ opaque: opM, trans: trM });

    return () => {
      opM.dispose();
      trM.dispose();
    };
  }, [atlas, atlasSize]);

  // Manage geometries with cleanup
  useEffect(() => {
    if (!processedData) return;
    
    let opG = null;
    let trG = null;

    if (processedData.opaqueData.count > 0) {
      opG = new THREE.PlaneGeometry(1, 1);
      const attr = new THREE.InstancedBufferAttribute(processedData.opaqueData.texIndices, 1);
      opG.setAttribute('aTexIdx', attr);
    }

    if (processedData.transData.count > 0) {
      trG = new THREE.PlaneGeometry(1, 1);
      const attr = new THREE.InstancedBufferAttribute(processedData.transData.texIndices, 1);
      trG.setAttribute('aTexIdx', attr);
    }

    setGeometries({ opaque: opG, trans: trG });

    return () => {
      if (opG) opG.dispose();
      if (trG) trG.dispose();
    };
  }, [processedData]);

  useEffect(() => {
    if (!processedData || !materials) return;
    const { opaqueData, transData } = processedData;

    [ {ref: meshRef, d: opaqueData}, {ref: transMeshRef, d: transData} ].forEach(({ref, d}) => {
      if (!ref.current || d.count === 0) return;
      for (let i = 0; i < d.count; i++) {
        const p = i * 6;
        tempObject.position.set(d.positions[p], d.positions[p+1] - avgY, d.positions[p+2]);
        tempObject.rotation.set(d.positions[p+3], d.positions[p+4], d.positions[p+5]);
        tempObject.updateMatrix();
        ref.current.setMatrixAt(i, tempObject.matrix);
      }
      ref.current.instanceMatrix.needsUpdate = true;
      ref.current.count = d.count;
    });
  }, [processedData, materials, avgY, geometries]);

  if (!processedData || !materials) return null;

  return (
    <group position={[data.x * 16, 0, data.z * 16]}>
      {geometries.opaque && (
        <instancedMesh key={"op_" + processedData.opaqueData.count} ref={meshRef} args={[geometries.opaque, materials.opaque, processedData.opaqueData.count]} frustumCulled={false} />
      )}
      {geometries.trans && (
        <instancedMesh key={"tr_" + processedData.transData.count} ref={transMeshRef} args={[geometries.trans, materials.trans, processedData.transData.count]} frustumCulled={false} />
      )}
    </group>
  );
});

const CameraController = ({ players, inspectedBlock, mode }) => {
  const { camera, controls } = useThree();
  const hasFocusedRef = useRef(false);

  useEffect(() => {
    hasFocusedRef.current = false;
  }, [mode]);

  useEffect(() => {
    if (inspectedBlock) {
      if (controls) {
        controls.target.set(inspectedBlock.x, 0, inspectedBlock.z);
        controls.update();
      }
    } else if (players && players.length > 0 && !hasFocusedRef.current) {
      const p = players[0];
      if (controls) {
        controls.target.set(p.x, 0, p.z);
      }
      if (mode === "2d") {
        camera.position.set(p.x, 100, p.z);
      } else {
        camera.position.set(p.x + 30, 30, p.z + 30);
      }
      if (controls) {
        controls.update();
      }
      hasFocusedRef.current = true;
    }
  }, [inspectedBlock, players, mode, camera, controls]);

  return null;
};

export default function MapView({ chunks, dictionary, inspectedBlock, mode, minY, maxY, players, atlasVersion }) {
  const controlsRef = useRef();
  const apiBase = window.location.port === '5173' ? 'http://localhost:8080' : '';
  const [atlas, setAtlas] = useState(null);

  useEffect(() => {
    sharedWorker.postMessage({ type: 'init', data: { dictionary } });
  }, [dictionary]);

  useEffect(() => {
    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin('anonymous');
    loader.load(apiBase + `/api/map/atlas.png?v=${atlasVersion}`, (tex) => {
      console.log("[MapView] Atlas loaded:", tex.image.width, "x", tex.image.height, "version:", atlasVersion);
      tex.magFilter = THREE.NearestFilter;
      tex.minFilter = THREE.NearestFilter;
      tex.flipY = false; 
      tex.needsUpdate = true;
      setAtlas(tex);
    });
  }, [apiBase, atlasVersion]);

  const avgY = useMemo(() => (inspectedBlock ? inspectedBlock.y : 64), [inspectedBlock]);

  if (!dictionary || !dictionary.blocks) {
    return <div style={{width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "#ccc", background: "#111"}}>Loading dictionary...</div>;
  }

  return (
    <div className="map-canvas-container" style={{ width: "100%", height: "100%", background: "#0a0a0a", position: "relative" }}>
      <Canvas gl={{ antialias: false, powerPreference: "high-performance", alpha: false }} dpr={[1, 2]}>
        <color attach="background" args={["#0a0a0a"]} />
        {mode === "2d" ? (
          <OrthographicCamera makeDefault position={[0, 100, 0]} zoom={20} up={[0, 0, -1]} far={1000} near={0.1} />
        ) : (
          <PerspectiveCamera makeDefault position={[30, 30, 30]} fov={45} far={2000} near={0.1} />
        )}
        <ambientLight intensity={1.5} />
        <pointLight position={[100, 100, 100]} intensity={2.0} />
        {mode !== "2d" && <Stars radius={300} depth={60} count={10000} factor={7} saturation={0} fade speed={1} />}

        <CameraController players={players} inspectedBlock={inspectedBlock} mode={mode} />

        <group>
          {Object.entries(chunks).map(([key, chunk]) => (
            <Chunk key={key} data={chunk} dictionary={dictionary} mode={mode} minY={minY} maxY={maxY} avgY={avgY} atlas={atlas} />
          ))}
        </group>

        {players && players.map(p => (
          <mesh key={p.uuid} position={[p.x, p.y - avgY, p.z]}>
            <cylinderGeometry args={[0.4, 0.4, 1.8, 8]} />
            <meshStandardMaterial color="#ff3b30" emissive="#ff3b30" emissiveIntensity={0.5} />
          </mesh>
        ))}

        {inspectedBlock && (
          <group position={[inspectedBlock.x, 0, inspectedBlock.z]}>
            <mesh position={[0, 0, 0]}><boxGeometry args={[1.02, 1.02, 1.02]} /><meshStandardMaterial color="#2196f3" emissive="#2196f3" emissiveIntensity={0.5} transparent opacity={0.4} /></mesh>     
            <mesh position={[0, 0, 0]}><boxGeometry args={[1.05, 1.05, 1.05]} /><meshBasicMaterial color="#fff" wireframe transparent opacity={0.8} depthTest={false} /></mesh>
          </group>
        )}
        <OrbitControls ref={controlsRef} makeDefault enableRotate={mode !== "2d"} screenSpacePanning target={[0, 0, 0]} />
        <gridHelper args={[1000, 100, "#222", "#111"]} position={[0, -1, 0]} />
      </Canvas>
      <div style={{ position: "absolute", bottom: "20px", left: "20px", color: "#888", fontSize: "0.8rem", pointerEvents: "none", background: "rgba(0,0,0,0.7)", padding: "8px 12px", borderRadius: "8px", border: "1px solid #333", fontFamily: "monospace" }}>
        {mode.toUpperCase()} | CHUNKS: {Object.keys(chunks).length} | Y: {minY} to {maxY} | ATLAS: {atlas ? 'READY' : 'LOADING'}
      </div>
    </div>
  )
}
