use crate::plugin_runtime::PluginFailure;
use base64::{Engine, engine::general_purpose::STANDARD};
use image::{ImageFormat, ImageReader};
use ring::digest;
use serde::Serialize;
use std::{
    collections::{HashMap, VecDeque},
    io::Cursor,
    sync::{Arc, Mutex, Weak},
    time::{Duration, Instant},
};
use tokio::sync::{Mutex as AsyncMutex, Semaphore};
#[path = "plugin_artwork_disk.rs"]
mod disk;

pub(super) const PREFIX: &str = "__bilimusic-artwork/";
const MIB: usize = 1024 * 1024;
const VIEW_BYTES: usize = 8 * MIB;
const INSTANCE_BYTES: usize = 16 * MIB;
const HOST_BYTES: usize = 64 * MIB;
const MAX_BODY: usize = 768 * 1024;
const MAX_ASSETS_PER_VIEW: usize = 256;
const CACHE_BYTES: usize = 16 * MIB;
const CACHE_ENTRIES: usize = 256;
const CACHE_TTL: Duration = Duration::from_secs(600);

#[derive(Clone, Copy, Eq, PartialEq, Hash)]
pub(super) enum Size {
    Thumbnail,
    Preview,
}

impl Size {
    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Thumbnail => "thumbnail",
            Self::Preview => "preview",
        }
    }

    fn side(self) -> usize {
        match self {
            Self::Thumbnail => 512,
            Self::Preview => 640,
        }
    }
}

#[derive(Default)]
struct Usage {
    total: usize,
    by_instance: HashMap<Arc<str>, usize>,
    by_view: HashMap<Arc<str>, usize>,
    cache: RemoteCache,
    partitions: HashMap<Arc<str>, Arc<Partition>>,
    hits: u64,
    disk_hits: u64,
    requests: u64,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
struct ImageKey {
    owner: [u8; 32],
    hash: [u8; 32],
    size: Size,
}

// An instance UUID is minted only after account, package digest and grants
// have been checked. Any change to that tuple retires the whole partition.
struct Partition {
    owner: [u8; 32],
    fetching: Semaphore,
    sources: Mutex<HashMap<ImageKey, Weak<Source>>>,
}

impl Partition {
    fn new(instance: &str) -> Self {
        Self {
            owner: sha(instance.as_bytes()),
            fetching: Semaphore::new(4),
            sources: Mutex::default(),
        }
    }
    fn source(&self, key: ImageKey) -> Result<Arc<Source>, PluginFailure> {
        let mut sources = self.sources.lock().map_err(|_| unavailable())?;
        if self.fetching.is_closed() {
            return Err(stale());
        }
        if let Some(source) = sources.get(&key).and_then(Weak::upgrade) {
            return Ok(source);
        }
        const LIMIT: usize = MAX_ASSETS_PER_VIEW * super::MAX_PAGES_PER_PLUGIN;
        if sources.len() >= LIMIT {
            sources.retain(|_, source| source.strong_count() > 0);
            if sources.len() >= LIMIT {
                return Err(limit());
            }
        }
        let source = Arc::new(Source::default());
        sources.insert(key, Arc::downgrade(&source));
        Ok(source)
    }
}

#[derive(Default)]
struct RemoteCache {
    images: HashMap<ImageKey, (Arc<Image>, Instant)>,
    lru: VecDeque<ImageKey>,
    bytes: usize,
}

impl RemoteCache {
    fn get(&mut self, key: ImageKey) -> Option<Arc<Image>> {
        let (image, added) = self.images.get(&key)?;
        if added.elapsed() >= CACHE_TTL {
            self.remove(key);
            return None;
        }
        let image = image.clone();
        self.lru.retain(|stored| *stored != key);
        self.lru.push_back(key);
        Some(image)
    }

    fn remove(&mut self, key: ImageKey) {
        if let Some((image, _)) = self.images.remove(&key) {
            self.bytes -= image.cost();
            self.lru.retain(|stored| *stored != key);
        }
    }

    fn trim(&mut self, bytes: usize, entries: usize) {
        while self.bytes > bytes || self.images.len() > entries {
            let key = self.lru[0];
            self.remove(key);
        }
    }

    fn insert(&mut self, key: ImageKey, image: Arc<Image>, budget: usize) {
        let bytes = image.cost();
        if bytes > budget {
            return;
        }
        self.remove(key);
        self.trim(budget - bytes, CACHE_ENTRIES - 1);
        self.bytes += bytes;
        self.images.insert(key, (image, Instant::now()));
        self.lru.push_back(key);
    }
}

pub(super) struct ArtworkBroker {
    usage: Mutex<Usage>,
    disk: disk::MediaDisk,
    fetching: Semaphore,
}

impl Default for ArtworkBroker {
    fn default() -> Self {
        Self {
            usage: Mutex::new(Usage::default()),
            disk: disk::MediaDisk::default(),
            fetching: Semaphore::new(8),
        }
    }
}

impl ArtworkBroker {
    pub(super) fn configure(&self, dir: std::path::PathBuf) {
        self.disk.configure(dir);
    }
    pub(super) fn retire(&self, instance: &str) {
        if let Ok(mut usage) = self.usage.lock()
            && let Some(partition) = usage.partitions.remove(instance)
        {
            partition.fetching.close();
            let keys = usage
                .cache
                .lru
                .iter()
                .filter(|key| key.owner == partition.owner)
                .copied()
                .collect::<Vec<_>>();
            for key in keys {
                usage.cache.remove(key);
            }
            self.disk.retire(partition.owner);
        }
    }

    fn partition(&self, instance: &str) -> Arc<Partition> {
        let mut usage = self
            .usage
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        usage
            .partitions
            .entry(instance.into())
            .or_insert_with(|| Arc::new(Partition::new(instance)))
            .clone()
    }

    fn cached(&self, key: ImageKey) -> Option<Arc<Image>> {
        let mut usage = self.usage.lock().ok()?;
        let result = usage.cache.get(key)?;
        usage.hits += 1;
        Some(result)
    }

    fn remember(&self, key: ImageKey, image: Arc<Image>) {
        if let Ok(mut usage) = self.usage.lock() {
            if !usage
                .partitions
                .values()
                .any(|partition| partition.owner == key.owner)
            {
                return;
            }
            let budget = CACHE_BYTES.min(HOST_BYTES - usage.total);
            usage.cache.insert(key, image, budget);
        }
    }

    fn reserve(
        self: &Arc<Self>,
        instance: &Arc<str>,
        view: &Arc<str>,
        bytes: usize,
    ) -> Option<Lease> {
        let mut usage = self.usage.lock().ok()?;
        if usage.total + bytes > HOST_BYTES
            || usage.by_instance.get(instance).copied().unwrap_or(0) + bytes > INSTANCE_BYTES
            || usage.by_view.get(view).copied().unwrap_or(0) + bytes > VIEW_BYTES
        {
            return None;
        }
        usage.total += bytes;
        let available = HOST_BYTES - usage.total;
        usage.cache.trim(available, CACHE_ENTRIES);
        *usage.by_instance.entry(instance.clone()).or_default() += bytes;
        *usage.by_view.entry(view.clone()).or_default() += bytes;
        Some(Lease {
            broker: self.clone(),
            instance: instance.clone(),
            view: view.clone(),
            bytes,
        })
    }
}

struct Lease {
    broker: Arc<ArtworkBroker>,
    instance: Arc<str>,
    view: Arc<str>,
    bytes: usize,
}

impl Lease {
    fn shrink(&mut self, remaining: usize) {
        let released = self.bytes - remaining;
        if released == 0 {
            return;
        }
        if let Ok(mut usage) = self.broker.usage.lock() {
            usage.total -= released;
            subtract(&mut usage.by_instance, &self.instance, released);
            subtract(&mut usage.by_view, &self.view, released);
        }
        self.bytes = remaining;
    }
}

fn subtract(counts: &mut HashMap<Arc<str>, usize>, key: &Arc<str>, bytes: usize) {
    if let std::collections::hash_map::Entry::Occupied(mut entry) = counts.entry(key.clone()) {
        *entry.get_mut() -= bytes;
        if *entry.get() == 0 {
            entry.remove();
        }
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.shrink(0);
    }
}

pub(super) struct PageArtwork {
    broker: Arc<ArtworkBroker>,
    instance: Arc<str>,
    view: Arc<str>,
    fetching: Semaphore,
    assets: Mutex<Assets>,
    partition: Arc<Partition>,
}

#[derive(Default)]
struct Assets {
    closed: bool,
    by_path: HashMap<String, Asset>,
    legacy: VecDeque<String>,
}

type Source = AsyncMutex<Weak<Image>>;

struct Asset {
    image: Arc<Image>,
    _source: Arc<Source>,
    persist: Option<ImageKey>,
    _lease: Lease,
}

struct Image {
    bytes: Vec<u8>,
    width: u32,
    height: u32,
    extension: &'static str,
}

impl Image {
    fn cost(&self) -> usize {
        // Reserve the stored body, the protocol response and a decoded RGBA surface.
        2 * self.bytes.len() + self.width as usize * self.height as usize * 4
    }
}

pub(super) struct Prepared(Asset);

#[derive(Serialize)]
pub(super) struct ArtworkResolution {
    pub(super) url: String,
    width: u32,
    height: u32,
    cost: usize,
}

fn sha(data: &[u8]) -> [u8; 32] {
    digest::digest(&digest::SHA256, data)
        .as_ref()
        .try_into()
        .expect("SHA-256 digest")
}
fn image_key(
    owner: [u8; 32],
    url: &str,
    scope: Option<&serde_json::Value>,
    size: Size,
) -> ImageKey {
    let mut hash = digest::Context::new(&digest::SHA256);
    hash.update(url.as_bytes());
    hash.update(&[0]);
    if let Some(scope) = scope {
        hash.update(scope.to_string().as_bytes());
    }
    ImageKey {
        owner,
        hash: hash.finish().as_ref().try_into().expect("SHA-256 digest"),
        size,
    }
}

impl PageArtwork {
    pub(super) fn new(broker: Arc<ArtworkBroker>, instance: &str, view: &str) -> Self {
        Self {
            partition: broker.partition(instance),
            broker,
            instance: instance.into(),
            view: view.into(),
            assets: Mutex::new(Assets::default()),
            fetching: Semaphore::new(3),
        }
    }

    pub(super) async fn load(
        &self,
        source: &str,
        scope: Option<&serde_json::Value>,
        size: Size,
    ) -> Result<Option<Prepared>, PluginFailure> {
        let local = scope.is_none() && source.starts_with("data:");
        let request = if local {
            None
        } else if let Some(request) = super::super::plugin_io::artwork_request(source, scope) {
            Some(request)
        } else {
            return Ok(None);
        };
        let key = image_key(
            self.partition.owner,
            request
                .as_ref()
                .map_or(source, |request| request.url.as_str()),
            scope,
            size,
        );
        let public = request.as_ref().is_some_and(|request| request.public_image);
        let shared = self.partition.source(key)?;
        let mut cached = shared.lock().await;
        if let Some(image) = cached
            .upgrade()
            .or_else(|| public.then(|| self.broker.cached(key)).flatten())
        {
            let lease = self.reserve(image.cost())?;
            *cached = Arc::downgrade(&image);
            drop(cached);
            return Ok(Some(Prepared(Asset {
                image,
                _source: shared,
                persist: None,
                _lease: lease,
            })));
        }
        let _page = self.fetching.acquire().await.map_err(|_| stale())?;
        let _plugin = self
            .partition
            .fetching
            .acquire()
            .await
            .map_err(|_| stale())?;
        let _host = self.broker.fetching.acquire().await.map_err(|_| stale())?;
        let max_pixels = size.side() * size.side();
        let max_body = if local {
            MAX_BODY
        } else {
            super::super::plugin_io::ARTWORK_BODY_LIMIT
        };
        let mut lease = self.reserve(2 * max_body + max_pixels * 4)?;
        let mut persist = None;
        let (mut bytes, expected) = if let Some(request) = request {
            let disk = if public {
                self.broker.disk.get(key).await
            } else {
                None
            };
            if let Some(bytes) = disk {
                if let Ok(mut usage) = self.broker.usage.lock() {
                    usage.disk_hits += 1;
                }
                (bytes, None)
            } else {
                if self.partition.fetching.is_closed() {
                    return Err(stale());
                }
                if let Ok(mut usage) = self.broker.usage.lock() {
                    usage.requests += 1;
                }
                let Some((bytes, cacheable)) =
                    super::super::plugin_io::fetch_artwork(request).await
                else {
                    return Ok(None);
                };
                if public && cacheable {
                    persist = Some(key);
                }
                (bytes, None)
            }
        } else {
            let Some((bytes, mime)) = decode_local(source) else {
                return Ok(None);
            };
            (bytes, Some(mime))
        };
        let Some((width, height, extension)) = inspect(&bytes, expected, size) else {
            return Ok(None);
        };
        bytes.shrink_to_fit();
        let image = Arc::new(Image {
            bytes,
            width,
            height,
            extension,
        });
        lease.shrink(image.cost());
        *cached = Arc::downgrade(&image);
        drop(cached);
        Ok(Some(Prepared(Asset {
            image,
            _source: shared,
            persist,
            _lease: lease,
        })))
    }

    fn reserve(&self, bytes: usize) -> Result<Lease, PluginFailure> {
        let mut assets = self.assets.lock().map_err(|_| unavailable())?;
        if assets.closed || self.partition.fetching.is_closed() {
            return Err(stale());
        }
        loop {
            if let Some(lease) = self.broker.reserve(&self.instance, &self.view, bytes) {
                return Ok(lease);
            }
            if !assets.evict_legacy() {
                return Err(limit());
            }
        }
    }

    pub(super) fn publish(
        &self,
        prepared: Prepared,
        legacy: bool,
    ) -> Result<ArtworkResolution, PluginFailure> {
        let mut assets = self.assets.lock().map_err(|_| unavailable())?;
        if assets.closed || self.partition.fetching.is_closed() {
            return Err(stale());
        }
        if assets.by_path.len() >= MAX_ASSETS_PER_VIEW && !assets.evict_legacy() {
            return Err(limit());
        }
        let Prepared(mut asset) = prepared;
        // The caller rechecks authority after the async fetch and before publish.
        if let Some(key) = asset.persist.take() {
            self.broker.remember(key, asset.image.clone());
            self.broker
                .disk
                .put(key, &asset.image.bytes, self.partition.clone());
        }
        let cost = asset.image.cost();
        let Image {
            width,
            height,
            extension,
            ..
        } = *asset.image;
        let path = format!("{PREFIX}{}.{extension}", uuid::Uuid::new_v4());
        assets.by_path.insert(path.clone(), asset);
        if legacy {
            assets.legacy.push_back(path.clone());
        }
        Ok(ArtworkResolution {
            url: format!("/{path}"),
            width,
            height,
            cost,
        })
    }

    pub(super) fn asset(&self, path: &str) -> Option<Vec<u8>> {
        self.assets
            .lock()
            .ok()?
            .by_path
            .get(path)
            .map(|asset| asset.image.bytes.clone())
    }

    pub(super) fn release(&self, url: &str) -> Result<(), PluginFailure> {
        let path = url
            .strip_prefix('/')
            .filter(|path| path.starts_with(PREFIX))
            .ok_or_else(|| PluginFailure::new("invalid_argument", "图片地址不属于插件资源"))?;
        let mut assets = self.assets.lock().map_err(|_| unavailable())?;
        assets.by_path.remove(path);
        assets.legacy.retain(|stored| stored != path);
        Ok(())
    }

    pub(super) fn close(&self) {
        self.fetching.close();
        if let Ok(mut assets) = self.assets.lock() {
            assets.closed = true;
            assets.by_path.clear();
            assets.legacy.clear();
        }
    }
}

impl Assets {
    fn evict_legacy(&mut self) -> bool {
        if let Some(path) = self.legacy.pop_front() {
            self.by_path.remove(&path);
            return true;
        }
        false
    }
}

fn decode_local(source: &str) -> Option<(Vec<u8>, ImageFormat)> {
    let (header, data) = source.split_once(',')?;
    let format = match header {
        "data:image/png;base64" => ImageFormat::Png,
        "data:image/jpeg;base64" => ImageFormat::Jpeg,
        "data:image/webp;base64" => ImageFormat::WebP,
        _ => return None,
    };
    if data.len() > MAX_BODY.div_ceil(3) * 4 {
        return None;
    }
    let bytes = STANDARD.decode(data).ok()?;
    (bytes.len() <= MAX_BODY).then_some((bytes, format))
}

fn inspect(
    bytes: &[u8],
    expected: Option<ImageFormat>,
    size: Size,
) -> Option<(u32, u32, &'static str)> {
    let format = image::guess_format(bytes).ok()?;
    if expected.is_some_and(|expected| expected != format) {
        return None;
    }
    let extension = match format {
        ImageFormat::Jpeg => "jpg",
        ImageFormat::Png if still_png(bytes) => "png",
        ImageFormat::WebP
            if !bytes
                .get(12..21)
                .is_some_and(|header| header.starts_with(b"VP8X") && header[8] & 0b10 != 0) =>
        {
            "webp"
        }
        _ => return None,
    };
    let (width, height) = ImageReader::with_format(Cursor::new(bytes), format)
        .into_dimensions()
        .ok()?;
    let side = size.side() as u32;
    ((1..=side).contains(&width) && (1..=side).contains(&height))
        .then_some((width, height, extension))
}

fn still_png(bytes: &[u8]) -> bool {
    let mut chunks = bytes.get(8..).unwrap_or_default();
    while let Some((head, rest)) = chunks.split_at_checked(8) {
        match &head[4..] {
            b"acTL" => return false,
            b"IDAT" => return true,
            _ => {}
        }
        let length = u32::from_be_bytes(head[..4].try_into().expect("PNG chunk header")) as usize;
        let Some(tail) = length.checked_add(4).and_then(|offset| rest.get(offset..)) else {
            return false;
        };
        chunks = tail;
    }
    false
}

fn stale() -> PluginFailure {
    PluginFailure::new("stale_context", "插件图片页面已关闭")
}
fn unavailable() -> PluginFailure {
    PluginFailure::new("internal", "插件图片暂时不可用")
}
fn limit() -> PluginFailure {
    PluginFailure::new("limit_exceeded", "插件图片资源已达到内存限额")
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ExtendedColorType, ImageEncoder, codecs::png::PngEncoder};

    pub(super) fn png(width: u32, height: u32) -> Vec<u8> {
        let mut image = Vec::new();
        PngEncoder::new(&mut image)
            .write_image(
                &vec![0; (width * height * 4) as usize],
                width,
                height,
                ExtendedColorType::Rgba8,
            )
            .unwrap();
        image
    }

    #[test]
    fn image_type_and_pixel_limits_match_the_protocol() {
        let wide = png(580, 1);
        assert!(inspect(&wide, None, Size::Thumbnail).is_none());
        assert_eq!(inspect(&wide, None, Size::Preview), Some((580, 1, "png")));
        assert!(inspect(&wide, Some(ImageFormat::Jpeg), Size::Preview).is_none());
        assert!(inspect(&wide[..16], None, Size::Thumbnail).is_none());
        let mut animated = wide;
        animated.splice(33..33, [0, 0, 0, 0, b'a', b'c', b'T', b'L', 0, 0, 0, 0]);
        assert!(inspect(&animated, None, Size::Preview).is_none());
    }

    #[test]
    fn budgets_include_reservations_and_restore_each_scope() {
        let broker = Arc::new(ArtworkBroker::default());
        let pages: Vec<_> = (0..8)
            .map(|index| {
                PageArtwork::new(broker.clone(), &(index / 2).to_string(), &index.to_string())
            })
            .collect();
        let mut leases: Vec<_> = pages
            .iter()
            .map(|page| page.reserve(VIEW_BYTES).unwrap())
            .collect();
        assert_eq!(broker.usage.lock().unwrap().total, HOST_BYTES);
        assert_eq!(pages[0].reserve(1).err().unwrap().code, "limit_exceeded");
        let outside = PageArtwork::new(broker.clone(), "outside", "outside");
        assert!(outside.reserve(1).is_err());
        leases.pop();
        let same_owner = PageArtwork::new(broker.clone(), "0", "third");
        assert!(same_owner.reserve(1).is_err());
        assert!(outside.reserve(1).is_ok());
        drop(leases);
        let usage = broker.usage.lock().unwrap();
        assert_eq!(usage.total, 0);
        assert!(usage.by_view.is_empty());
        assert!(usage.by_instance.is_empty());
    }

    #[tokio::test]
    async fn page_scoped_assets_are_revoked_on_release_and_close() {
        let broker = Arc::new(ArtworkBroker::default());
        let owner = PageArtwork::new(broker.clone(), "instance", "first-page");
        let other = PageArtwork::new(broker.clone(), "instance", "second-page");
        let png = png(12, 8);
        let source = format!("data:image/png;base64,{}", STANDARD.encode(&png));
        for _ in 0..50 {
            let prepared = owner
                .load(&source, None, Size::Thumbnail)
                .await
                .unwrap()
                .unwrap();
            let image = owner.publish(prepared, false).unwrap();
            let path = image.url.strip_prefix('/').unwrap();
            assert_eq!(owner.asset(path).as_deref(), Some(png.as_slice()));
            assert!(other.asset(path).is_none());
            other.release(&image.url).unwrap();
            assert!(owner.asset(path).is_some());
            owner.release(&image.url).unwrap();
            assert!(owner.asset(path).is_none());
            assert_eq!(broker.usage.lock().unwrap().total, 0);
        }
        let prepared = owner
            .load(&source, None, Size::Thumbnail)
            .await
            .unwrap()
            .unwrap();
        let published = owner
            .load(&source, None, Size::Thumbnail)
            .await
            .unwrap()
            .unwrap();
        let image = owner.publish(published, true).unwrap();
        owner.close();
        assert!(owner.publish(prepared, false).is_err());
        assert!(owner.asset(image.url.strip_prefix('/').unwrap()).is_none());
        assert_eq!(broker.usage.lock().unwrap().total, 0);
    }

    #[tokio::test]
    async fn public_bytes_survive_reopening_without_sharing_urls_or_bypassing_grants() {
        let broker = Arc::new(ArtworkBroker::default());
        let url = "https://i0.hdslb.com/bfs/cover.jpg";
        let grant = serde_json::json!({"allow": [{"origin": "https://i0.hdslb.com", "pathPrefix": "/bfs/", "methods": ["GET"]}]});
        let key = image_key(sha(b"plugin"), url, Some(&grant), Size::Thumbnail);
        let image = Arc::new(Image {
            bytes: png(12, 8),
            width: 12,
            height: 8,
            extension: "png",
        });
        broker.partition("plugin");
        broker.remember(key, image.clone());
        let mut last_path = String::new();
        for cycle in 0..50 {
            let page = PageArtwork::new(broker.clone(), "plugin", &cycle.to_string());
            assert!(page.asset(&last_path).is_none());
            assert!(
                page.load(url, Some(&serde_json::json!({})), Size::Thumbnail)
                    .await
                    .unwrap()
                    .is_none()
            );
            let prepared = page
                .load(url, Some(&grant), Size::Thumbnail)
                .await
                .unwrap()
                .unwrap();
            assert!(Arc::ptr_eq(&image, &prepared.0.image));
            let resolution = page.publish(prepared, false).unwrap();
            assert_eq!(resolution.cost, image.cost());
            let path = resolution.url.trim_start_matches('/');
            assert_ne!(path, last_path);
            page.close();
            assert!(page.asset(path).is_none());
            last_path = path.to_owned();
        }
        let usage = broker.usage.lock().unwrap();
        assert_eq!(usage.total, 0);
        assert!(usage.by_view.is_empty());
        assert_eq!(usage.cache.bytes, image.cost());
        assert_eq!((usage.hits, usage.requests), (50, 0));
    }

    #[test]
    fn byte_cache_evicts_the_least_recent_image_and_drops_expired_entries() {
        let mut cache = RemoteCache::default();
        let image = Arc::new(Image {
            bytes: vec![0; 10],
            width: 1,
            height: 1,
            extension: "png",
        });
        let [first, second, third] =
            ["first", "second", "third"].map(|url| image_key([0; 32], url, None, Size::Thumbnail));
        cache.insert(first, image.clone(), 48);
        cache.insert(second, image.clone(), 48);
        assert!(cache.get(first).is_some());
        cache.insert(third, image, 48);
        assert!(cache.get(second).is_none());
        assert_eq!(cache.bytes, 48);
        cache.images.get_mut(&first).unwrap().1 -= CACHE_TTL;
        assert!(cache.get(first).is_none());
        assert_eq!(cache.bytes, 24);
    }

    #[tokio::test]
    async fn ownership_scope_and_retirement_fence_queued_results() {
        let broker = Arc::new(ArtworkBroker::default());
        let a = PageArtwork::new(broker.clone(), "session-a", "one");
        let b = PageArtwork::new(broker.clone(), "session-a", "two");
        let c = PageArtwork::new(broker.clone(), "session-b", "three");
        let url = format!("data:image/png;base64,{}", STANDARD.encode(png(12, 8)));
        let (first, second, foreign) = tokio::join!(
            a.load(&url, None, Size::Thumbnail),
            b.load(&url, None, Size::Thumbnail),
            c.load(&url, None, Size::Thumbnail)
        );
        let first = first.unwrap().unwrap();
        let second = second.unwrap().unwrap();
        let foreign = foreign.unwrap().unwrap();
        assert!(Arc::ptr_eq(&first.0.image, &second.0.image));
        assert!(!Arc::ptr_eq(&first.0.image, &foreign.0.image));
        let key = image_key(a.partition.owner, &url, None, Size::Thumbnail);
        let changed = image_key(
            a.partition.owner,
            &url,
            Some(&serde_json::json!({"scope":"other"})),
            Size::Thumbnail,
        );
        assert!(key != changed);
        let first_image = first.0.image.clone();
        broker.remember(key, first_image.clone());
        assert!(broker.cached(key).is_some() && broker.cached(changed).is_none());
        assert_eq!(a.partition.fetching.available_permits(), 4);
        assert_eq!(broker.fetching.available_permits(), 8);
        assert_eq!(a.fetching.available_permits(), 3);
        broker.retire("session-a");
        assert!(b.publish(second, false).is_err());
        broker.remember(key, first_image);
        assert!(broker.cached(key).is_none());
        assert!(c.publish(foreign, false).is_ok());
    }

    #[tokio::test]
    async fn same_source_shares_the_image_but_each_consumer_owns_its_url() {
        let broker = Arc::new(ArtworkBroker::default());
        let page = PageArtwork::new(broker.clone(), "instance", "page");
        let source = format!("data:image/png;base64,{}", STANDARD.encode(png(12, 8)));
        let first = page
            .load(&source, None, Size::Thumbnail)
            .await
            .unwrap()
            .unwrap();
        let second = page
            .load(&source, None, Size::Thumbnail)
            .await
            .unwrap()
            .unwrap();
        assert!(Arc::ptr_eq(&first.0.image, &second.0.image));
        let first = page.publish(first, false).unwrap().url;
        let second = page.publish(second, false).unwrap().url;
        assert_ne!(first, second);
        page.release(&first).unwrap();
        assert!(page.asset(first.strip_prefix('/').unwrap()).is_none());
        assert!(page.asset(second.strip_prefix('/').unwrap()).is_some());
        page.release(&second).unwrap();
        assert_eq!(broker.usage.lock().unwrap().total, 0);
    }
}
