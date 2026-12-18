from __future__ import annotations

"""Project-level Git staging and commit RPCs.

``ProjectGitServiceMixin`` supplies the service methods and ``dispatch_project_git``
routes the ``project/git_*`` RPCs; ``app_server_project_move`` composes both into
its service and controller. Keeping these operations here prevents that module
from turning into a large Git controller.
"""

import subprocess
import os
from pathlib import Path
from typing import Any

from app.agent_runtime import AgentStatus
from app.app_server import JsonRpcError
from app.projects import ProjectStoreError


def _safe_git_path(value: Any) -> str:
    text = str(value or "").replace("\\", "/").strip()
    if not text:
        return ""
    text = text.lstrip("/")
    parts = [part for part in text.split("/") if part and part != "."]
    if any(part == ".." for part in parts):
        raise ValueError("project git path must stay inside the project")
    return "/".join(parts)


def _run_git(root: Path, *args: str, timeout: float = 8) -> subprocess.CompletedProcess[str] | None:
    try:
        process = subprocess.Popen(
            ["git", "-C", str(root), *args],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0,
        )
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            # Killing only the Git launcher leaves Windows children holding
            # stdout/stderr open, so subprocess.run's cleanup can hang forever.
            if os.name == "nt":
                try:
                    subprocess.run(["taskkill", "/PID", str(process.pid), "/T", "/F"],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            process.kill()
            # Always bound cleanup too, even if a descendant escaped the tree.
            try:
                process.communicate(timeout=1)
            except subprocess.TimeoutExpired:
                pass
            return None
        return subprocess.CompletedProcess(process.args, process.returncode, stdout, stderr)
    except (FileNotFoundError, OSError, subprocess.TimeoutExpired):
        return None


def _is_git_repo(root: Path) -> bool:
    result = _run_git(root, "rev-parse", "--is-inside-work-tree", timeout=3)
    return bool(result and result.returncode == 0 and result.stdout.strip().casefold() == "true")


def _head_sha(root: Path) -> str:
    result = _run_git(root, "rev-parse", "--short", "HEAD", timeout=3)
    if result and result.returncode == 0:
        return result.stdout.strip()
    return ""


def _has_staged_changes(root: Path) -> bool:
    result = _run_git(root, "diff", "--cached", "--quiet", timeout=5)
    if result is None:
        return False
    return result.returncode == 1


def _git_error(result: subprocess.CompletedProcess[str] | None, fallback: str) -> str:
    if result is None:
        return fallback
    message = (result.stderr or result.stdout or "").strip()
    return message or fallback


def _root_or_rpc_error(service: Any, project_id: str) -> tuple[Any, Path]:
    if hasattr(service, "_project_root_or_error"):
        return service._project_root_or_error(project_id)

    try:
        project = service.projects.get(project_id)
    except KeyError as exc:
        raise JsonRpcError(-32004, "project not found") from exc
    except ProjectStoreError as exc:
        raise JsonRpcError(-32028, f"could not read project registry: {exc}") from exc

    root = Path(project.root).expanduser()
    try:
        resolved = root.resolve()
    except OSError:
        resolved = root.absolute()
    return project, resolved


def _project_busy(service: Any, project_id: str) -> bool:
    for session in service._list_session_objects():
        try:
            if str(service._resolved_project_id(session) or "") != project_id:
                continue
        except Exception:
            continue
        if service._is_active(session.session_id) or session.status in {
            AgentStatus.RUNNING,
            AgentStatus.WAITING_APPROVAL,
        }:
            return True
    return False


def _git_status(service: Any, root: Path) -> dict[str, Any]:
    # Imported at call time: app_server_project_move imports this module.
    from app.app_server_project_move import _parse_git_status

    return _parse_git_status(root)


def _validate_project_repo(service: Any, params: dict[str, Any]) -> tuple[Any, Path, str]:
    project_id = service._required_text(params, "projectId")
    project, root = _root_or_rpc_error(service, project_id)
    if not root.exists():
        raise JsonRpcError(-32032, "project folder does not exist")
    if not root.is_dir():
        raise JsonRpcError(-32033, "project root is not a directory")
    if not _is_git_repo(root):
        raise JsonRpcError(-32035, "这个项目不是 Git 仓库，不能执行 Git 操作。")
    if _project_busy(service, project_id):
        raise JsonRpcError(-32036, "项目内有任务正在运行，结束后再执行 Git 操作。")
    return project, root, project_id


GIT_PROJECT_CAPABILITIES = {
    "gitStage": True, "gitUnstage": True, "gitCommit": True,
    "gitRepository": True, "gitBranches": True, "gitWorktrees": True,
    "gitSync": True, "gitPullRequest": True,
}

_GIT_WORKFLOW_METHODS = frozenset({
    "repository", "init", "bind", "switch_branch", "delete_branch", "fetch", "pull", "push",
    "create_worktree", "remove_worktree", "create_pr",
})

_NOT_HANDLED = object()


class ProjectGitServiceMixin:
    """Stage, unstage and commit in a project's repository."""

    def project_git_stage(self, params: dict[str, Any]) -> dict[str, Any]:
        project, root, project_id = _validate_project_repo(self, params)
        path = _safe_git_path(params.get("path"))
        args = ("add", "--", path) if path else ("add", "--all")
        result = _run_git(root, *args, timeout=12)
        if result is None or result.returncode != 0:
            raise JsonRpcError(-32037, _git_error(result, "git add failed"))
        return {
            "projectId": project_id,
            "projectName": project.name,
            "root": str(root),
            "path": path,
            "git": _git_status(self, root),
        }

    def project_git_unstage(self, params: dict[str, Any]) -> dict[str, Any]:
        project, root, project_id = _validate_project_repo(self, params)
        path = _safe_git_path(params.get("path"))
        args = ("reset", "--", path) if path else ("reset", "--")
        result = _run_git(root, *args, timeout=12)
        if result is None or result.returncode != 0:
            raise JsonRpcError(-32038, _git_error(result, "git reset failed"))
        return {
            "projectId": project_id,
            "projectName": project.name,
            "root": str(root),
            "path": path,
            "git": _git_status(self, root),
        }

    def project_git_commit(self, params: dict[str, Any]) -> dict[str, Any]:
        project, root, project_id = _validate_project_repo(self, params)
        message = str(params.get("message") or "").strip()
        if not message:
            raise JsonRpcError(-32602, "提交信息不能为空。")
        if len(message) > 500:
            raise JsonRpcError(-32602, "提交信息不能超过 500 个字符。")
        if not _has_staged_changes(root):
            raise JsonRpcError(-32039, "没有已暂存的变更。请先暂存文件再提交。")

        before = _head_sha(root)
        result = _run_git(root, "commit", "-m", message, timeout=20)
        if result is None or result.returncode != 0:
            raise JsonRpcError(-32040, _git_error(result, "git commit failed"))
        after = _head_sha(root)
        payload = {
            "projectId": project_id,
            "projectName": project.name,
            "root": str(root),
            "message": message,
            "before": before,
            "commitSha": after,
            "summary": (result.stdout or "").strip(),
            "git": _git_status(self, root),
        }
        self._notify("project/updated", {"projectId": project_id, "reason": "git_commit", "commitSha": after})
        return payload


def dispatch_project_git(service: Any, method: str, params: dict[str, Any]) -> Any:
    """Handle a ``project/git_*`` RPC, or return ``NOT_HANDLED``."""
    if not method.startswith("project/git_"):
        return _NOT_HANDLED
    action = method.removeprefix("project/git_")
    if action in _GIT_WORKFLOW_METHODS:
        from app.project_git_workflow import execute
        return execute(service, action, params, JsonRpcError)
    if action == "stage":
        return service.project_git_stage(params)
    if action == "unstage":
        return service.project_git_unstage(params)
    if action == "commit":
        return service.project_git_commit(params)
    return _NOT_HANDLED


NOT_HANDLED = _NOT_HANDLED

__all__ = ["GIT_PROJECT_CAPABILITIES", "NOT_HANDLED", "ProjectGitServiceMixin", "dispatch_project_git"]
