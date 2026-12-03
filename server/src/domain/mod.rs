pub mod path;
pub mod project;
pub mod settings;
pub mod terminal_tree;
pub mod thread;

use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DomainError {
    #[error("thread is currently working or awaiting input and cannot be archived")]
    ThreadBusy,
    #[error("thread has been deleted")]
    ThreadDeleted,
    #[error("thread not found: {0}")]
    NotFound(String),
    #[error("project not found: {0}")]
    ProjectNotFound(String),
    #[error("project has been removed: {0}")]
    ProjectDeleted(String),
    #[error("invalid parameters: {0}")]
    InvalidInput(String),
}

impl DomainError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::ThreadBusy => "thread_busy",
            Self::ThreadDeleted => "thread_deleted",
            Self::NotFound(_) => "not_found",
            Self::ProjectNotFound(_) => "not_found",
            Self::ProjectDeleted(_) => "project_deleted",
            Self::InvalidInput(_) => "invalid_params",
        }
    }
}
