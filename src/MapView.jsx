import React, { useRef, useMemo, useEffect, useState } from "react"
import { Canvas, useThree } from "@react-three/fiber"
import { OrbitControls, Stars, PerspectiveCamera, OrthographicCamera } from "@react-three/drei"
import * as THREE from "three"

const sharedWorker = new Worker(new URL('./chunkWorker.js', import.meta.url));
const chunkCallbacks = new Map();

sharedWorker.addEventListener('message', (e) => {
  if (e.data && e.data.type === 'result') {
    const callback = chunkCallbacks.get(e.data.chunkId);
    if (callback) callback(e.data);
  } else if (e.data && e.data.type === 'log') {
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
    
    const hasUvVertex = shader.vertexShader.includes("#include <uv_vertex>");
    const hasMapFragment = shader.fragmentShader.includes("#include <map_fragment>");
    console.warn(`[Shader] compiling for isTransparent=${isTransparent}. Has uv_vertex: ${hasUvVertex}, Has map_fragment: ${hasMapFragment}`);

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
        float texIdx = floor(vTexIdx + 0.5);
        float u = mod(texIdx, size) / size;
        float v = 1.0 - (floor(texIdx / size) + 1.0) / size;
        vec2 customUv = vec2(u, v) + vMapUv / size;
        vec4 sampledColor = texture2D( map, customUv );
        if (sampledColor.a < 0.1) {
          // Fallback: show standard grey for opaque or semi-transparent blue for trans blocks
          diffuseColor = ${isTransparent ? 'vec4(0.1, 0.4, 0.9, 0.6)' : 'vec4(0.5, 0.5, 0.5, 1.0)'};
        } else {
          diffuseColor *= sampledColor;
          if (diffuseColor.a < 0.1) discard;
        }
      #endif
      `
    );
  };
  return mat;
};

const Chunk = React.memo(({ data, dictionary, mode, minY, maxY, materials }) => {
  const meshRef = useRef();
  const transMeshRef = useRef();
  const opaqueGeoRef = useRef(null);
  const transGeoRef = useRef(null);
  const [processedData, setProcessedData] = useState(null);
  const [readyToRender, setReadyToRender] = useState(false);
  const chunkId = `${data.x}_${data.z}_${mode}`;

  const texture = useMemo(() => {
    if (mode === "2d" && data.tileUrl) {
      const tex = new THREE.TextureLoader().load(data.tileUrl);
      tex.magFilter = THREE.NearestFilter;
      tex.minFilter = THREE.NearestFilter;
      return tex;
    }
    return null;
  }, [data.tileUrl, mode]);

  useEffect(() => {
    if (mode === "2d") return;

    chunkCallbacks.set(chunkId, (result) => {
      setProcessedData(result);
    });

    sharedWorker.postMessage({
      type: 'process',
      data: { blocks: data.blocks, minY, maxY, mode, chunkId, dictionary }
    });

    return () => {
      chunkCallbacks.delete(chunkId);
    };
  }, [data.blocks, minY, maxY, mode, chunkId, dictionary]);

  // Clean up geometries strictly on unmount to avoid GPU buffer corruption during frame rendering
  useEffect(() => {
    return () => {
      if (opaqueGeoRef.current) opaqueGeoRef.current.dispose();
      if (transGeoRef.current) transGeoRef.current.dispose();
    };
  }, []);

  // Update geometries and ready state
  useEffect(() => {
    if (mode === "2d") {
      setReadyToRender(true);
      return;
    }
    if (!processedData || !materials) return;
    const { opaqueData, transData } = processedData;

    const width = 16;
    const bbox = new THREE.Box3(
      new THREE.Vector3(0, minY, 0),
      new THREE.Vector3(width, maxY, width)
    );
    const bsphere = new THREE.Sphere();
    bbox.getBoundingSphere(bsphere);

    if (opaqueData.count > 0) {
      if (!opaqueGeoRef.current) {
        opaqueGeoRef.current = new THREE.PlaneGeometry(1, 1);
      }
      const attr = new THREE.InstancedBufferAttribute(opaqueData.texIndices, 1);
      attr.needsUpdate = true;
      opaqueGeoRef.current.setAttribute('aTexIdx', attr);
      opaqueGeoRef.current.boundingBox = bbox;
      opaqueGeoRef.current.boundingSphere = bsphere;
    }

    if (transData.count > 0) {
      if (!transGeoRef.current) {
        transGeoRef.current = new THREE.PlaneGeometry(1, 1);
      }
      const attr = new THREE.InstancedBufferAttribute(transData.texIndices, 1);
      attr.needsUpdate = true;
      transGeoRef.current.setAttribute('aTexIdx', attr);
      transGeoRef.current.boundingBox = bbox;
      transGeoRef.current.boundingSphere = bsphere;
    }

    setReadyToRender(true);
  }, [processedData, minY, maxY, mode, materials]);

  // Update instance matrices
  useEffect(() => {
    if (mode === "2d") return;
    if (!readyToRender || !processedData || !materials) return;
    const { opaqueData, transData } = processedData;
    const tempObject = new THREE.Object3D();

    [ {ref: meshRef, d: opaqueData}, {ref: transMeshRef, d: transData} ].forEach(({ref, d}) => {
      if (!ref.current || d.count === 0) return;
      for (let i = 0; i < d.count; i++) {
        const p = i * 9;
        tempObject.position.set(d.positions[p], d.positions[p+1], d.positions[p+2]);
        tempObject.rotation.set(d.positions[p+3], d.positions[p+4], d.positions[p+5]);
        tempObject.scale.set(d.positions[p+6], d.positions[p+7], d.positions[p+8]);
        tempObject.updateMatrix();
        ref.current.setMatrixAt(i, tempObject.matrix);
      }
      ref.current.instanceMatrix.needsUpdate = true;
      ref.current.count = d.count;
    });
  }, [readyToRender, processedData, materials, mode]);

  if (mode === "2d") {
    if (!readyToRender || !texture) return null;
    return (
      <mesh position={[data.x * 16 + 8, 0, data.z * 16 + 8]} rotation={[-Math.PI / 2, 0, 0]}>
        <planeGeometry args={[16, 16]} />
        <meshBasicMaterial map={texture} transparent={true} />
      </mesh>
    );
  }

  if (!readyToRender || !processedData || !materials) return null;

  console.warn(`[Chunk ${chunkId}] Rendering. Opaque map present:`, !!materials.opaque.map, "Key:", "op_" + processedData.opaqueData.count + "_" + (materials.opaque.map ? "textured" : "colored"));

  return (
    <group position={[data.x * 16, 0, data.z * 16]}>
      {processedData.opaqueData.count > 0 && opaqueGeoRef.current && (
        <instancedMesh 
          key={"op_" + processedData.opaqueData.count + "_" + (materials.opaque.map ? "textured" : "colored")} 
          ref={meshRef} 
          args={[opaqueGeoRef.current, null, processedData.opaqueData.count]} 
          material={materials.opaque} 
          frustumCulled={false} 
        />
      )}
      {processedData.transData.count > 0 && transGeoRef.current && (
        <instancedMesh 
          key={"tr_" + processedData.transData.count + "_" + (materials.trans.map ? "textured" : "colored")} 
          ref={transMeshRef} 
          args={[transGeoRef.current, null, processedData.transData.count]} 
          material={materials.trans} 
          frustumCulled={false} 
        />
      )}
    </group>
  );
});

const CameraController = ({ players, inspectedBlock, mode, avgY }) => {
  const { camera, controls } = useThree();
  const hasFocusedRef = useRef(false);

  useEffect(() => {
    hasFocusedRef.current = false;
  }, [mode, camera, controls]);

  useEffect(() => {
    if (inspectedBlock) {
      if (controls) {
        controls.target.set(inspectedBlock.x, 0, inspectedBlock.z);
        controls.update();
      }
    } else if (players && players.length > 0 && !hasFocusedRef.current) {
      const p = players[0];
      const targetY = p.y - avgY;
      if (controls) {
        controls.target.set(p.x, targetY, p.z);
        if (mode === "2d") {
          camera.position.set(p.x, targetY + 100, p.z);
        } else {
          camera.position.set(p.x + 30, targetY + 30, p.z + 30);
        }
        controls.update();
        hasFocusedRef.current = true;
      }
    }
  }, [inspectedBlock, players, mode, camera, controls, avgY]);

  return null;
};

export default function MapView({ chunks, dictionary, inspectedBlock, mode, minY, maxY, players, atlasVersion }) {
  const controlsRef = useRef();
  const apiBase = window.location.port !== '8080' ? 'http://localhost:8080' : '';
  const [atlas, setAtlas] = useState(null);
  const [materials, setMaterials] = useState(null);

  useEffect(() => {
    sharedWorker.postMessage({ type: 'init', data: { dictionary } });
  }, [dictionary]);

  // Clean atlas on unmount
  useEffect(() => {
    return () => {
      setAtlas(prev => {
        if (prev) prev.dispose();
        return null;
      });
    };
  }, []);

  useEffect(() => {
    console.warn("[MapView] Triggering atlas load for version:", atlasVersion);
    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin('anonymous');
    loader.load(
      apiBase + `/api/map/atlas.png?v=${atlasVersion}`, 
      (tex) => {
        console.warn("[MapView] Atlas load success for version:", atlasVersion, "size:", tex.image?.width, "x", tex.image?.height);
        tex.magFilter = THREE.NearestFilter;
        tex.minFilter = THREE.NearestFilter;
        tex.flipY = true; 
        tex.needsUpdate = true;
        setAtlas(prev => {
          if (prev) prev.dispose();
          return tex;
        });
      },
      undefined,
      (err) => {
        console.error("[MapView] Atlas load failed for version:", atlasVersion, err);
      }
    );
  }, [apiBase, atlasVersion]);

  // Centralized materials management - we do NOT dispose materials on update to avoid WebGL state corruption during frame rendering
  useEffect(() => {
    console.warn("[MapView] Recreating materials. Atlas is present:", !!atlas, "Dictionary blocks count:", dictionary?.blocks ? Object.keys(dictionary.blocks).length : 0);
    const atlasSize = dictionary?.atlasSize || 32;
    const opM = atlas 
      ? createAtlasMaterial(atlas, atlasSize, false) 
      : new THREE.MeshStandardMaterial({ color: 0x00ff00, side: THREE.DoubleSide, roughness: 1.0 });
    const trM = atlas 
      ? createAtlasMaterial(atlas, atlasSize, true) 
      : new THREE.MeshStandardMaterial({ color: 0x0000ff, transparent: true, opacity: 0.6, side: THREE.DoubleSide });
      
    setMaterials({ opaque: opM, trans: trM });
  }, [atlas, dictionary]);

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

        <CameraController players={players} inspectedBlock={inspectedBlock} mode={mode} avgY={avgY} />

        <group position={[0, -avgY, 0]}>
          {Object.entries(chunks).map(([key, chunk]) => (
            <Chunk key={key} data={chunk} dictionary={dictionary} mode={mode} minY={minY} maxY={maxY} materials={materials} />
          ))}

          {players && players.map(p => (
            <mesh key={p.uuid} position={[p.x, p.y, p.z]}>
              <cylinderGeometry args={[0.4, 0.4, 1.8, 8]} />
              <meshStandardMaterial color="#ff3b30" emissive="#ff3b30" emissiveIntensity={0.5} />
            </mesh>
          ))}

          {inspectedBlock && (
            <group position={[inspectedBlock.x, inspectedBlock.y, inspectedBlock.z]}>
              <mesh position={[0, 0, 0]}><boxGeometry args={[1.02, 1.02, 1.02]} /><meshStandardMaterial color="#2196f3" emissive="#2196f3" emissiveIntensity={0.5} transparent opacity={0.4} /></mesh>     
              <mesh position={[0, 0, 0]}><boxGeometry args={[1.05, 1.05, 1.05]} /><meshBasicMaterial color="#fff" wireframe transparent opacity={0.8} depthTest={false} /></mesh>
            </group>
          )}
        </group>
        <OrbitControls ref={controlsRef} makeDefault enableRotate={mode !== "2d"} screenSpacePanning target={[0, 0, 0]} />
      </Canvas>
      <div style={{ position: "absolute", bottom: "20px", left: "20px", color: "#888", fontSize: "0.8rem", pointerEvents: "none", background: "rgba(0,0,0,0.7)", padding: "8px 12px", borderRadius: "8px", border: "1px solid #333", fontFamily: "monospace" }}>
        {mode.toUpperCase()} | CHUNKS: {Object.keys(chunks).length} | Y: {minY} to {maxY} | ATLAS: {atlas ? 'READY' : 'LOADING'}
      </div>
    </div>
  )
}
