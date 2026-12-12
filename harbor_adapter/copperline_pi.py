import os
import shlex
from pathlib import Path, PurePosixPath
from typing import Any, Literal, override

from pydantic import Field

from harbor.agents.installed.pi import Pi, PiOptions
from harbor.environments.base import BaseEnvironment

_REPO_ROOT = Path(__file__).resolve().parent.parent
_REMOTE_PLUGIN_DIR = PurePosixPath("/tmp/copperline-pi-router")
_REMOTE_EXTENSION_PATH = _REMOTE_PLUGIN_DIR / "extensions" / "router.ts"
_REMOTE_POLICY_PATH = _REMOTE_PLUGIN_DIR / "policy.yaml"


class CopperlinePiOptions(PiOptions):
    engine: Literal["heuristic", "scored"] = Field(
        default="heuristic",
        description="Copperline decision engine (heuristic or scored).",
    )


class CopperlinePi(Pi):
    """Harbor adapter that runs Pi with the Copperline router extension."""

    options_model = CopperlinePiOptions
    options: CopperlinePiOptions

    @staticmethod
    @override
    def name() -> str:
        return "copperline-pi"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await super().install(environment)

        await self.exec_as_agent(
            environment,
            command=f"mkdir -p {shlex.quote(str(_REMOTE_PLUGIN_DIR))}",
        )

        for dirname in ("extensions", "src"):
            local_dir = _REPO_ROOT / dirname
            await environment.upload_dir(
                local_dir,
                str(_REMOTE_PLUGIN_DIR / dirname),
            )

        for filename in ("policy.yaml", "package.json", "package-lock.json", "tsconfig.json"):
            local_file = _REPO_ROOT / filename
            if local_file.exists():
                await environment.upload_file(
                    local_file,
                    str(_REMOTE_PLUGIN_DIR / filename),
                )

        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                ". ~/.nvm/nvm.sh; "
                f"cd {shlex.quote(str(_REMOTE_PLUGIN_DIR))} && "
                "npm ci --omit=dev --no-audit --no-fund"
            ),
        )

    @override
    def build_cli_flags(self) -> str:
        base_flags = super().build_cli_flags()
        ext_flag = f"--extension {shlex.quote(str(_REMOTE_EXTENSION_PATH))}"
        return f"{base_flags} {ext_flag}".strip()

    @override
    async def exec_as_agent(
        self,
        environment: BaseEnvironment,
        command: str,
        env: dict[str, str] | None = None,
        cwd: str | None = None,
        timeout_sec: int | None = None,
    ) -> Any:
        merged_env = dict(env or {})
        merged_env.setdefault("COPPERLINE_POLICY_PATH", str(_REMOTE_POLICY_PATH))
        merged_env.setdefault(
            "COPPERLINE_TRACES_DIR",
            str(self.environment_logs_dir / "copperline-traces"),
        )
        merged_env.setdefault("COPPERLINE_ENGINE", self.options.engine)

        for key in (
            "GEMINI_API_KEY",
            "GEMINI_API_KEY_BACKUP",
            "GEMINI_API_KEY_2",
            "GEMINI_API_KEY_BACKUP_1",
            "GEMINI_API_KEY_BACKUP_2",
            "OPENROUTER_API_KEY",
            "OPENROUTER_API_KEY_BACKUP",
            "OPENROUTER_API_KEY_2",
            "ROUTER_ENGINE",
        ):
            val = os.environ.get(key)
            if val and key not in merged_env:
                merged_env[key] = val

        return await super().exec_as_agent(
            environment,
            command,
            env=merged_env,
            cwd=cwd,
            timeout_sec=timeout_sec,
        )

