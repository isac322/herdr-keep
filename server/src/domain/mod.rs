pub mod agents;
pub mod doc_canonical;
pub mod path;
pub mod project;
pub mod session;
pub mod settings;
pub mod terminal_tree;

use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DomainError {
    #[error("session is currently working or awaiting input and cannot be archived")]
    SessionBusy,
    #[error("session has been deleted")]
    SessionDeleted,
    #[error("session not found: {0}")]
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
            Self::SessionBusy => "session_busy",
            Self::SessionDeleted => "session_deleted",
            Self::NotFound(_) => "not_found",
            Self::ProjectNotFound(_) => "not_found",
            Self::ProjectDeleted(_) => "project_deleted",
            Self::InvalidInput(_) => "invalid_params",
        }
    }
}
