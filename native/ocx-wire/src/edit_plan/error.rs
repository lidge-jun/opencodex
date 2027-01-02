use std::fmt;

use crate::edit_plan::{Pointer, StageId};
use crate::json_doc::JsonObjectEditError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditError {
    InvalidPointer {
        pointer: String,
    },
    MissingParent {
        stage: StageId,
        seq: usize,
        pointer: String,
    },
    MissingKey {
        stage: StageId,
        seq: usize,
        pointer: String,
    },
    KeyAlreadyExists {
        stage: StageId,
        seq: usize,
        pointer: String,
    },
    IndexOutOfBounds {
        stage: StageId,
        seq: usize,
        pointer: String,
        index: usize,
        len: usize,
    },
    TypeMismatch {
        stage: StageId,
        seq: usize,
        pointer: String,
        expected: &'static str,
    },
    ArrayIndexOrderFixed {
        stage: StageId,
        seq: usize,
        pointer: String,
    },
    InvalidTarget {
        stage: StageId,
        seq: usize,
        pointer: String,
        reason: &'static str,
    },
}

impl fmt::Display for EditError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidPointer { pointer } => write!(f, "invalid JSON pointer: {pointer:?}"),
            Self::MissingParent {
                stage,
                seq,
                pointer,
            } => write!(f, "stage {stage} step {seq}: missing parent at {pointer}"),
            Self::MissingKey {
                stage,
                seq,
                pointer,
            } => write!(f, "stage {stage} step {seq}: missing key at {pointer}"),
            Self::KeyAlreadyExists {
                stage,
                seq,
                pointer,
            } => write!(
                f,
                "stage {stage} step {seq}: key already exists at {pointer}"
            ),
            Self::IndexOutOfBounds {
                stage,
                seq,
                pointer,
                index,
                len,
            } => write!(
                f,
                "stage {stage} step {seq}: index {index} out of bounds (len {len}) at {pointer}"
            ),
            Self::TypeMismatch {
                stage,
                seq,
                pointer,
                expected,
            } => write!(
                f,
                "stage {stage} step {seq}: expected {expected} at {pointer}"
            ),
            Self::ArrayIndexOrderFixed {
                stage,
                seq,
                pointer,
            } => write!(
                f,
                "stage {stage} step {seq}: ECMA-262 array-index key order is fixed at {pointer}"
            ),
            Self::InvalidTarget {
                stage,
                seq,
                pointer,
                reason,
            } => write!(f, "stage {stage} step {seq}: {reason} at {pointer}"),
        }
    }
}

impl std::error::Error for EditError {}

pub(crate) fn map_object_error(
    err: JsonObjectEditError,
    stage: StageId,
    seq: usize,
    pointer: &Pointer,
) -> EditError {
    let pointer = pointer.to_string();
    match err {
        JsonObjectEditError::MissingKey => EditError::MissingKey {
            stage,
            seq,
            pointer,
        },
        JsonObjectEditError::KeyAlreadyExists => EditError::KeyAlreadyExists {
            stage,
            seq,
            pointer,
        },
        JsonObjectEditError::IndexOutOfBounds { index, len } => EditError::IndexOutOfBounds {
            stage,
            seq,
            pointer,
            index,
            len,
        },
        JsonObjectEditError::ArrayIndexOrderFixed => EditError::ArrayIndexOrderFixed {
            stage,
            seq,
            pointer,
        },
    }
}
