mod error;
mod pointer;

use std::fmt;

pub use error::EditError;
use error::map_object_error;
pub use pointer::{Pointer, PointerSegment};

use crate::json_doc::{JsString, JsonDoc, JsonValue};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum StageId {
    Ingress,
    Normalize,
    Route,
    Policy,
    Replay,
    Finalize,
    Custom(u16),
}

impl fmt::Display for StageId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Ingress => f.write_str("ingress"),
            Self::Normalize => f.write_str("normalize"),
            Self::Route => f.write_str("route"),
            Self::Policy => f.write_str("policy"),
            Self::Replay => f.write_str("replay"),
            Self::Finalize => f.write_str("finalize"),
            Self::Custom(id) => write!(f, "custom({id})"),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Edit {
    Set {
        pointer: Pointer,
        value: JsonValue,
    },
    Remove {
        pointer: Pointer,
    },
    InsertAt {
        parent: Pointer,
        index: usize,
        key: Option<JsString>,
        value: JsonValue,
    },
    RenameKeepingPlace {
        parent: Pointer,
        from: JsString,
        to: JsString,
    },
    MoveToEnd {
        pointer: Pointer,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum EditKind {
    Set,
    Remove,
    InsertAt,
    RenameKeepingPlace,
    MoveToEnd,
}

impl Edit {
    pub fn kind(&self) -> EditKind {
        match self {
            Self::Set { .. } => EditKind::Set,
            Self::Remove { .. } => EditKind::Remove,
            Self::InsertAt { .. } => EditKind::InsertAt,
            Self::RenameKeepingPlace { .. } => EditKind::RenameKeepingPlace,
            Self::MoveToEnd { .. } => EditKind::MoveToEnd,
        }
    }

    fn target_display(&self) -> String {
        match self {
            Self::Set { pointer, .. } | Self::Remove { pointer } | Self::MoveToEnd { pointer } => {
                pointer.to_string()
            }
            Self::InsertAt {
                parent, index, key, ..
            } => match key {
                Some(k) => format!("{parent}[{index}:{k}]"),
                None => format!("{parent}[{index}]"),
            },
            Self::RenameKeepingPlace { parent, from, to } => {
                format!("{parent}({from}->{to})")
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditOutcome {
    Applied,
    NoOp,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditTraceEntry {
    pub stage: StageId,
    pub seq: usize,
    pub kind: EditKind,
    pub target: String,
    pub outcome: EditOutcome,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EditTrace {
    pub stages_executed: Vec<StageId>,
    pub entries: Vec<EditTraceEntry>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EditStep {
    pub stage: StageId,
    pub seq: usize,
    pub edit: Edit,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct EditPlan {
    steps: Vec<EditStep>,
}

impl EditPlan {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.steps.len()
    }

    pub fn is_empty(&self) -> bool {
        self.steps.is_empty()
    }

    pub fn steps(&self) -> &[EditStep] {
        &self.steps
    }

    pub fn push(&mut self, stage: StageId, edit: Edit) -> &mut Self {
        let seq = self.steps.len();
        self.steps.push(EditStep { stage, seq, edit });
        self
    }

    pub fn set(&mut self, stage: StageId, pointer: Pointer, value: JsonValue) -> &mut Self {
        self.push(stage, Edit::Set { pointer, value })
    }

    pub fn remove(&mut self, stage: StageId, pointer: Pointer) -> &mut Self {
        self.push(stage, Edit::Remove { pointer })
    }

    pub fn insert_object_key_at(
        &mut self,
        stage: StageId,
        parent: Pointer,
        index: usize,
        key: impl Into<JsString>,
        value: JsonValue,
    ) -> &mut Self {
        self.push(
            stage,
            Edit::InsertAt {
                parent,
                index,
                key: Some(key.into()),
                value,
            },
        )
    }

    pub fn insert_array_item_at(
        &mut self,
        stage: StageId,
        parent: Pointer,
        index: usize,
        value: JsonValue,
    ) -> &mut Self {
        self.push(
            stage,
            Edit::InsertAt {
                parent,
                index,
                key: None,
                value,
            },
        )
    }

    pub fn rename_keeping_place(
        &mut self,
        stage: StageId,
        parent: Pointer,
        from: impl Into<JsString>,
        to: impl Into<JsString>,
    ) -> &mut Self {
        self.push(
            stage,
            Edit::RenameKeepingPlace {
                parent,
                from: from.into(),
                to: to.into(),
            },
        )
    }

    pub fn move_to_end(&mut self, stage: StageId, pointer: Pointer) -> &mut Self {
        self.push(stage, Edit::MoveToEnd { pointer })
    }

    /// Executes all edits deterministically ordered by `(stage, seq)` on a clone of `doc`.
    /// Atomicity: on error, the caller's original document is never mutated.
    pub fn apply(&self, doc: &JsonDoc) -> Result<(JsonDoc, EditTrace), EditError> {
        let mut ordered: Vec<&EditStep> = self.steps.iter().collect();
        ordered.sort_by_key(|step| (step.stage, step.seq));

        let mut working = doc.clone();
        let mut trace = EditTrace::default();

        for step in ordered {
            if trace.stages_executed.last().copied() != Some(step.stage) {
                trace.stages_executed.push(step.stage);
            }
            let outcome = apply_step(working.root_mut(), step)?;
            trace.entries.push(EditTraceEntry {
                stage: step.stage,
                seq: step.seq,
                kind: step.edit.kind(),
                target: step.edit.target_display(),
                outcome,
            });
        }

        Ok((working, trace))
    }
}

fn apply_step(root: &mut JsonValue, step: &EditStep) -> Result<EditOutcome, EditError> {
    let stage = step.stage;
    let seq = step.seq;
    match &step.edit {
        Edit::Set { pointer, value } => apply_set(root, stage, seq, pointer, value.clone()),
        Edit::Remove { pointer } => apply_remove(root, stage, seq, pointer),
        Edit::InsertAt {
            parent,
            index,
            key,
            value,
        } => apply_insert_at(
            root,
            stage,
            seq,
            parent,
            *index,
            key.as_ref(),
            value.clone(),
        ),
        Edit::RenameKeepingPlace { parent, from, to } => {
            apply_rename(root, stage, seq, parent, from, to)
        }
        Edit::MoveToEnd { pointer } => apply_move_to_end(root, stage, seq, pointer),
    }
}

fn apply_set(
    root: &mut JsonValue,
    stage: StageId,
    seq: usize,
    pointer: &Pointer,
    value: JsonValue,
) -> Result<EditOutcome, EditError> {
    let Some((last, parent_segments)) = pointer.segments().split_last() else {
        if root.same_value(&value) {
            return Ok(EditOutcome::NoOp);
        }
        *root = value;
        return Ok(EditOutcome::Applied);
    };
    let parent = resolve_mut(root, parent_segments, stage, seq, pointer)?;
    match (last, parent) {
        (PointerSegment::Key(key) | PointerSegment::Token(key), JsonValue::Object(obj)) => {
            if obj.get_key(key).is_some_and(|cur| cur.same_value(&value)) {
                return Ok(EditOutcome::NoOp);
            }
            obj.set(key.clone(), value);
            Ok(EditOutcome::Applied)
        }
        (PointerSegment::Index(idx), JsonValue::Array(arr)) => {
            set_array_index(arr, *idx, value, stage, seq, pointer)
        }
        (PointerSegment::Token(tok), JsonValue::Array(arr)) => {
            let idx =
                pointer::parse_rfc6901_array_index(tok).ok_or_else(|| EditError::TypeMismatch {
                    stage,
                    seq,
                    pointer: pointer.to_string(),
                    expected: "array index",
                })?;
            set_array_index(arr, idx, value, stage, seq, pointer)
        }
        (PointerSegment::Key(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "object",
        }),
        (PointerSegment::Index(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "array",
        }),
        (PointerSegment::Token(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "object or array",
        }),
    }
}

fn set_array_index(
    arr: &mut [JsonValue],
    idx: usize,
    value: JsonValue,
    stage: StageId,
    seq: usize,
    pointer: &Pointer,
) -> Result<EditOutcome, EditError> {
    let len = arr.len();
    let slot = arr
        .get_mut(idx)
        .ok_or_else(|| EditError::IndexOutOfBounds {
            stage,
            seq,
            pointer: pointer.to_string(),
            index: idx,
            len,
        })?;
    if slot.same_value(&value) {
        return Ok(EditOutcome::NoOp);
    }
    *slot = value;
    Ok(EditOutcome::Applied)
}

fn apply_remove(
    root: &mut JsonValue,
    stage: StageId,
    seq: usize,
    pointer: &Pointer,
) -> Result<EditOutcome, EditError> {
    let Some((last, parent_segments)) = pointer.segments().split_last() else {
        return Err(EditError::InvalidTarget {
            stage,
            seq,
            pointer: pointer.to_string(),
            reason: "cannot remove document root",
        });
    };
    let parent = resolve_mut(root, parent_segments, stage, seq, pointer)?;
    match (last, parent) {
        (PointerSegment::Key(key) | PointerSegment::Token(key), JsonValue::Object(obj)) => {
            Ok(if obj.remove_key(key).is_some() {
                EditOutcome::Applied
            } else {
                EditOutcome::NoOp
            })
        }
        (PointerSegment::Index(idx), JsonValue::Array(arr)) => {
            remove_array_index(arr, *idx, stage, seq, pointer)
        }
        (PointerSegment::Token(tok), JsonValue::Array(arr)) => {
            let idx =
                pointer::parse_rfc6901_array_index(tok).ok_or_else(|| EditError::TypeMismatch {
                    stage,
                    seq,
                    pointer: pointer.to_string(),
                    expected: "array index",
                })?;
            remove_array_index(arr, idx, stage, seq, pointer)
        }
        (PointerSegment::Key(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "object",
        }),
        (PointerSegment::Index(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "array",
        }),
        (PointerSegment::Token(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "object or array",
        }),
    }
}

fn remove_array_index(
    arr: &mut Vec<JsonValue>,
    idx: usize,
    stage: StageId,
    seq: usize,
    pointer: &Pointer,
) -> Result<EditOutcome, EditError> {
    let len = arr.len();
    if idx >= len {
        return Err(EditError::IndexOutOfBounds {
            stage,
            seq,
            pointer: pointer.to_string(),
            index: idx,
            len,
        });
    }
    arr.remove(idx);
    Ok(EditOutcome::Applied)
}

fn apply_insert_at(
    root: &mut JsonValue,
    stage: StageId,
    seq: usize,
    parent_ptr: &Pointer,
    index: usize,
    key: Option<&JsString>,
    value: JsonValue,
) -> Result<EditOutcome, EditError> {
    let container = resolve_mut(root, parent_ptr.segments(), stage, seq, parent_ptr)?;
    match (container, key) {
        (JsonValue::Object(obj), Some(key)) => obj
            .insert_string_entry_at(index, key.clone(), value)
            .map(|()| EditOutcome::Applied)
            .map_err(|err| map_object_error(err, stage, seq, parent_ptr)),
        (JsonValue::Array(arr), None) => {
            let len = arr.len();
            if index > len {
                return Err(EditError::IndexOutOfBounds {
                    stage,
                    seq,
                    pointer: parent_ptr.to_string(),
                    index,
                    len,
                });
            }
            arr.insert(index, value);
            Ok(EditOutcome::Applied)
        }
        (JsonValue::Object(_), None) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: parent_ptr.to_string(),
            expected: "object key for InsertAt",
        }),
        (JsonValue::Array(_), Some(_)) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: parent_ptr.to_string(),
            expected: "array without key for InsertAt",
        }),
        (_, Some(_)) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: parent_ptr.to_string(),
            expected: "object",
        }),
        (_, None) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: parent_ptr.to_string(),
            expected: "array",
        }),
    }
}

fn apply_rename(
    root: &mut JsonValue,
    stage: StageId,
    seq: usize,
    parent_ptr: &Pointer,
    from: &JsString,
    to: &JsString,
) -> Result<EditOutcome, EditError> {
    let container = resolve_mut(root, parent_ptr.segments(), stage, seq, parent_ptr)?;
    let obj = container
        .as_object_mut()
        .ok_or_else(|| EditError::TypeMismatch {
            stage,
            seq,
            pointer: parent_ptr.to_string(),
            expected: "object",
        })?;
    obj.rename_string_key_keeping_place(from, to.clone())
        .map(|changed| {
            if changed {
                EditOutcome::Applied
            } else {
                EditOutcome::NoOp
            }
        })
        .map_err(|err| map_object_error(err, stage, seq, parent_ptr))
}

fn apply_move_to_end(
    root: &mut JsonValue,
    stage: StageId,
    seq: usize,
    pointer: &Pointer,
) -> Result<EditOutcome, EditError> {
    let Some((last, parent_segments)) = pointer.segments().split_last() else {
        return Err(EditError::InvalidTarget {
            stage,
            seq,
            pointer: pointer.to_string(),
            reason: "cannot move document root",
        });
    };
    let parent = resolve_mut(root, parent_segments, stage, seq, pointer)?;
    match (last, parent) {
        (PointerSegment::Key(key) | PointerSegment::Token(key), JsonValue::Object(obj)) => obj
            .move_string_key_to_end(key)
            .map(|changed| {
                if changed {
                    EditOutcome::Applied
                } else {
                    EditOutcome::NoOp
                }
            })
            .map_err(|err| map_object_error(err, stage, seq, pointer)),
        (PointerSegment::Index(idx), JsonValue::Array(arr)) => {
            move_array_index_to_end(arr, *idx, stage, seq, pointer)
        }
        (PointerSegment::Token(tok), JsonValue::Array(arr)) => {
            let idx =
                pointer::parse_rfc6901_array_index(tok).ok_or_else(|| EditError::TypeMismatch {
                    stage,
                    seq,
                    pointer: pointer.to_string(),
                    expected: "array index",
                })?;
            move_array_index_to_end(arr, idx, stage, seq, pointer)
        }
        (PointerSegment::Key(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "object",
        }),
        (PointerSegment::Index(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "array",
        }),
        (PointerSegment::Token(_), _) => Err(EditError::TypeMismatch {
            stage,
            seq,
            pointer: pointer.to_string(),
            expected: "object or array",
        }),
    }
}

fn move_array_index_to_end(
    arr: &mut [JsonValue],
    idx: usize,
    stage: StageId,
    seq: usize,
    pointer: &Pointer,
) -> Result<EditOutcome, EditError> {
    let len = arr.len();
    if idx >= len {
        return Err(EditError::IndexOutOfBounds {
            stage,
            seq,
            pointer: pointer.to_string(),
            index: idx,
            len,
        });
    }
    if idx + 1 == len {
        return Ok(EditOutcome::NoOp);
    }
    arr[idx..].rotate_left(1);
    Ok(EditOutcome::Applied)
}

fn resolve_mut<'a>(
    mut cursor: &'a mut JsonValue,
    segments: &[PointerSegment],
    stage: StageId,
    seq: usize,
    full_pointer: &Pointer,
) -> Result<&'a mut JsonValue, EditError> {
    for segment in segments {
        cursor = match (segment, cursor) {
            (PointerSegment::Key(key) | PointerSegment::Token(key), JsonValue::Object(obj)) => obj
                .get_key_mut(key)
                .ok_or_else(|| EditError::MissingParent {
                    stage,
                    seq,
                    pointer: full_pointer.to_string(),
                })?,
            (PointerSegment::Index(idx), JsonValue::Array(arr)) => {
                let len = arr.len();
                arr.get_mut(*idx)
                    .ok_or_else(|| EditError::IndexOutOfBounds {
                        stage,
                        seq,
                        pointer: full_pointer.to_string(),
                        index: *idx,
                        len,
                    })?
            }
            (PointerSegment::Token(tok), JsonValue::Array(arr)) => {
                let idx = pointer::parse_rfc6901_array_index(tok).ok_or_else(|| {
                    EditError::TypeMismatch {
                        stage,
                        seq,
                        pointer: full_pointer.to_string(),
                        expected: "array index",
                    }
                })?;
                let len = arr.len();
                arr.get_mut(idx)
                    .ok_or_else(|| EditError::IndexOutOfBounds {
                        stage,
                        seq,
                        pointer: full_pointer.to_string(),
                        index: idx,
                        len,
                    })?
            }
            (PointerSegment::Key(_), _) => {
                return Err(EditError::TypeMismatch {
                    stage,
                    seq,
                    pointer: full_pointer.to_string(),
                    expected: "object",
                });
            }
            (PointerSegment::Index(_), _) => {
                return Err(EditError::TypeMismatch {
                    stage,
                    seq,
                    pointer: full_pointer.to_string(),
                    expected: "array",
                });
            }
            (PointerSegment::Token(_), _) => {
                return Err(EditError::TypeMismatch {
                    stage,
                    seq,
                    pointer: full_pointer.to_string(),
                    expected: "object or array",
                });
            }
        };
    }
    Ok(cursor)
}
