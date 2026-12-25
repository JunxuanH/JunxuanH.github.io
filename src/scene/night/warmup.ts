/**
 * Keeps the loading overlay moving while the city's pipelines build (main.ts pre-warm).
 *
 * A synchronous createRenderPipeline returns at once but queues its compile in the browser's GPU process. The next
 * canvas upload then waits for that whole queue on the main thread: a 256×160 sign once held the page for 8 s. Here
 * every pipeline is requested asynchronously instead. three skips a draw whose pipeline is not ready, so all passes
 * (reflection, MRT, bloom) are covered by the ordinary render call and no renderer state is held across an await.
 */
import * as THREE from 'three/webgpu';

/** With the GPU idle, a pipeline still missing after this long is not coming (mobile drivers can drop the promise). */
const STUCK_MS = 8000;
/** However busy the GPU looks, stop waiting without any progress after this. */
const GIVE_UP_MS = 45000;
/** Blocking builds done per frame when there is no async path. One always runs, so one long compile can exceed it. */
const SLICE_MS = 24;
const timeout = (ms: number) => new Promise<false>((r) => setTimeout(() => r(false), ms));

export function createWarmup(renderer: THREE.WebGPURenderer, breathe: () => Promise<unknown>) {
  const backend = (renderer as any).backend;
  const create = backend.createRenderPipeline;
  const pending = new Map<Promise<unknown>, any>(); // compiling in the driver
  const queue: any[] = []; // to be built here, a few per frame
  // WebGL2 without KHR_parallel_shader_compile links on the main thread, and one render can ask for dozens.
  let sync = !backend.isWebGPUBackend && !backend.parallel;
  let rescued = 0;

  backend.createRenderPipeline = function (renderObject: any, promises: Promise<unknown>[] | null = null) {
    if (promises) return create.call(this, renderObject, promises);
    // The render object may move on to another pipeline before this one is built, so pin the one asked for.
    const request = Object.create(renderObject, { pipeline: { value: renderObject.pipeline } });
    if (sync) { queue.push(request); return; }
    const started: Promise<unknown>[] = [];
    create.call(this, renderObject, started);
    for (const p of started) {
      pending.set(p, request);
      const drop = () => { pending.delete(p); };
      p.then(drop, drop);
    }
  };

  /** Queue whatever never came back for a blocking build, and stop trusting the async path: slow beats invisible. */
  const rescue = () => {
    sync = true;
    for (const request of pending.values()) if (!backend.get(request.pipeline).pipeline) { queue.push(request); rescued++; }
    pending.clear();
    console.warn('[night] async pipelines never finished, building', rescued, 'directly');
  };

  /** Wait for the GPU to finish what was submitted; false if it is still busy after `ms`. WebGL2 has no cheap equivalent. */
  const drained = async (ms = STUCK_MS): Promise<boolean> => {
    const done = backend.device?.queue?.onSubmittedWorkDone?.();
    return done ? Promise.race([done.then(() => true, () => true), timeout(ms)]) : true;
  };

  return {
    get pending() { return pending.size + queue.length; },
    drained,
    /**
     * Render now, even if the browser has not presented a frame since the last call. three runs a scene pass once per
     * animation frame, so on a stalled page a second render in the same frame quietly skips the scene, and everything
     * it was meant to build lands in a later, much longer render.
     */
    render(pipeline: { render(): void }) {
      (renderer as any)._nodes.nodeFrame.update();
      pipeline.render();
    },
    /** Wait until at most `limit` pipelines are still compiling, building queued ones along the way. */
    async settle(limit = 0) {
      let left = pending.size, since = performance.now();
      while (queue.length || pending.size > limit) {
        if (queue.length) {
          const t = performance.now();
          do create.call(backend, queue.shift(), null); while (queue.length && performance.now() - t < SLICE_MS);
          await breathe();
          continue;
        }
        await Promise.race([...pending.keys(), timeout(500)]);
        const quiet = performance.now() - since;
        if (pending.size < left) { left = pending.size; since = performance.now(); }
        else if (quiet > GIVE_UP_MS) rescue();
        else if (quiet > STUCK_MS && await drained(1000)) {
          // The GPU has nothing left to do. Allow the last callbacks to land, then call it.
          await timeout(1000);
          if (pending.size >= left) rescue();
        }
      }
    },
    /** Hand pipeline creation back to three. */
    dispose() { backend.createRenderPipeline = create; },
  };
}

/** Every plain image / canvas texture the meshes' materials sample, whether through a map slot or a TSL node. */
export function collectTextures(meshes: THREE.Object3D[]) {
  const textures = new Set<THREE.Texture>(), materials = new Set<any>();
  const add = (t: any) => {
    if (!t?.isTexture || t.isRenderTargetTexture || t.isVideoTexture || t.isDepthTexture || t.isStorageTexture || t.isFramebufferTexture) return;
    const img = t.image;
    if (t.version > 0 && img && (img.width || img.naturalWidth) && img.complete !== false) textures.add(t);
  };
  for (const o of meshes as any[]) for (const m of Array.isArray(o.material) ? o.material : [o.material]) if (m) materials.add(m);
  for (const m of materials) {
    for (const value of Object.values(m) as any[]) {
      if (value?.isTexture) add(value);
      else if (value?.isNode) value.traverse((n: any) => { if (n.isTextureNode) add(n.value); });
    }
  }
  return [...textures];
}

/**
 * three names each skinned / instanced mesh's matrix buffer after a global node id, so two meshes with the same shader
 * produce different WGSL and compile separately: about a third of the city's pipelines were such copies. Numbering the
 * buffers per shader instead gives equal source text, which three's program and pipeline caches then share. The data
 * still comes from each object's own bind group. Call before the first render.
 */
export function shareBufferShaders(renderer: THREE.WebGPURenderer) {
  const backend = (renderer as any).backend;
  if (!backend.isWebGPUBackend) return;
  const make = backend.createNodeBuilder;
  backend.createNodeBuilder = function (...args: unknown[]) {
    const builder = make.apply(this, args), names = new Map<number, string>(), get = builder.getUniformFromNode;
    builder.getUniformFromNode = function (node: any, type: string, stage: string, name: string | null = null) {
      if (!name && type === 'buffer') {
        name = names.get(node.id) ?? `NodeBuffer_${names.size}`;
        names.set(node.id, name);
      }
      return get.call(this, node, type, stage, name);
    };
    return builder;
  };
}
