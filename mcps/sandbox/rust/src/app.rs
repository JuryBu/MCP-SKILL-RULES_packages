//! 全局共享应用上下文（AppContext）：统一汇总配置、水位接纳、托管许可注册表、
//! 冷桥句柄、Launch/Codex/Session 管理器与优雅停机信号。

use std::sync::atomic::AtomicBool;
use std::sync::Arc;
use tokio::sync::Notify;

use crate::admission::{AdmissionController, AdmissionLimits, ManagedLeaseRegistry};
use crate::cold_bridge::ColdBridge;
use crate::config::SandboxConfig;
use crate::tools::codex::CodexManager;
use crate::tools::launch::LaunchManager;
use crate::tools::session::SessionManager;

pub struct AppContext {
    pub config: SandboxConfig,
    pub admission: Arc<AdmissionController>,
    pub lease_registry: Arc<ManagedLeaseRegistry>,
    pub cold_bridge: Arc<ColdBridge>,
    pub session_manager: Arc<SessionManager>,
    pub launch_manager: Arc<LaunchManager>,
    pub codex_manager: Arc<CodexManager>,
    pub shutdown_flag: Arc<AtomicBool>,
    pub shutdown_notify: Arc<Notify>,
}

impl AppContext {
    pub fn new(config: SandboxConfig) -> Arc<Self> {
        let admission = AdmissionController::new(AdmissionLimits::from_env());
        let lease_registry = ManagedLeaseRegistry::new(Arc::clone(&admission));
        let shutdown_flag = Arc::new(AtomicBool::new(false));
        let shutdown_notify = Arc::new(Notify::new());
        let cold_bridge = Arc::new(ColdBridge::new(
            config.clone(),
            Arc::clone(&lease_registry),
        ));
        let session_manager = Arc::new(SessionManager::new(
            config.clone(),
            Arc::clone(&admission),
        ));
        let launch_manager = Arc::new(LaunchManager::new(
            config.clone(),
            Arc::clone(&admission),
            Arc::clone(&lease_registry),
        ));
        let codex_manager = Arc::new(CodexManager::new(
            config.clone(),
            Arc::clone(&admission),
        ));

        Arc::new(Self {
            config,
            admission,
            lease_registry,
            cold_bridge,
            session_manager,
            launch_manager,
            codex_manager,
            shutdown_flag,
            shutdown_notify,
        })
    }

    pub async fn shutdown(&self) {
        self.session_manager.shutdown().await;
        self.codex_manager.shutdown().await;
        self.launch_manager.shutdown().await;
        self.cold_bridge.shutdown().await;
        let _ = self.lease_registry.release_all_by_tag("cold_bridge");
    }
}
