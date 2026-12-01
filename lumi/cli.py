"""Lumi CLI 统一入口

用法:
    lumi -p "query"         # 非交互模式：执行 prompt 后退出
    lumi serve              # 启动 WebSocket 服务（供 desktop / web 前端连接）
    lumi update             # 升级 Lumi 自身（PyPI 包 lumi-harness）
    lumi status             # 这台机的现状：版本 / 数据目录 / 服务通不通
    lumi logs -f            # 跟踪运行日志
    lumi env status         # 工具链（uv / node / rg / officecli）状态
    lumi env install [tool] # 装齐缺失项 / 装指定工具到工具箱
    lumi feishu config      # 飞书渠道配置读写（key=value；app_secret=- 走 stdin）
    lumi feishu diagnose    # 飞书接入体检（本地环境 + 凭证/权限/事件/发布）
    lumi feishu sync-skills # 飞书技能包 → 渠道绑定项目的 .lumi/skills/
    lumi mcp add/list/...   # MCP 服务器配置（与 desktop MCP 面板同一份数据）
"""

from __future__ import annotations

import json
import os
import sys
from dataclasses import asdict
from pathlib import Path
from typing import Annotated

import typer

app = typer.Typer(
    name="lumi",
    help="Lumi AI Agent",
    invoke_without_command=True,
    no_args_is_help=False,
)


def _show_version(value: bool) -> None:
    if value:
        from lumi import __version__

        typer.echo(__version__)
        raise typer.Exit()


@app.callback(invoke_without_command=True)
def _default(
    ctx: typer.Context,
    version: Annotated[
        bool,
        typer.Option(
            "--version",
            help="显示版本号",
            callback=_show_version,
            is_eager=True,
        ),
    ] = False,
    prompt: Annotated[
        str | None,
        typer.Option("-p", "--prompt", help="非交互模式：执行 prompt 后退出"),
    ] = None,
    privileged_danger: Annotated[
        bool,
        typer.Option(
            "--privileged-danger",
            help="特权模式：跳过所有工具审批（危险；仅 -p 模式）",
        ),
    ] = False,
    accept_edits: Annotated[
        bool,
        typer.Option(
            "--accept-edits",
            help="自动放行文件编辑(write/edit)，bash 仍需审批（仅 -p 模式）",
        ),
    ] = False,
) -> None:
    """运行 Lumi：-p 非交互执行 prompt；无参数显示帮助。前端经 `lumi serve` 连接。"""
    # 工具箱 bin 追加到 PATH 末尾（系统同名优先）：每个子命令的探测、agent 子进程
    # 都看到同一份 uv/rg/node/lark-cli
    from lumi.gateway.toolbox import inject_path

    inject_path()
    _export_lumi_bin()
    if ctx.invoked_subcommand is not None:
        # 这些选项只作用于 -p，配子命令时明确报错，避免被静默丢弃。
        if prompt is not None or privileged_danger or accept_edits:
            raise typer.BadParameter(
                "-p / --privileged-danger / --accept-edits 仅用于 `lumi -p` 模式，"
                "不能与子命令同用"
            )
        return

    if prompt is not None:
        _run_headless(prompt, privileged=privileged_danger, accept_edits=accept_edits)
    else:
        typer.echo(ctx.get_help())


def _redact_token(record) -> bool:
    """uvicorn 日志里的 ?token=… 打码（WS 握手行走 uvicorn.error，HTTP 走 uvicorn.access）。"""
    import re

    if isinstance(record.args, tuple):
        record.args = tuple(
            re.sub(r"token=[^&\s\"]+", "token=***", a) if isinstance(a, str) else a
            for a in record.args
        )
    return True


@app.command("migrate")
def migrate(
    check: bool = typer.Option(False, "--check", help="只检查需要迁移的数据（默认）"),
    apply: bool = typer.Option(False, "--apply", help="离线迁移旧数据，不创建备份"),
) -> None:
    """临时命令：将旧数据迁移为当前格式；执行 --apply 前请停止 Lumi 后端。"""
    if check and apply:
        raise typer.BadParameter("--check 与 --apply 不能同时使用")
    import asyncio

    from lumi._migrate import migrate as run_migration

    try:
        for line in asyncio.run(run_migration(apply=apply)):
            typer.echo(line)
    except Exception as error:
        typer.echo(f"迁移失败：{error}", err=True)
        raise typer.Exit(1) from error


@app.command("serve")
def serve(
    host: str = typer.Option("127.0.0.1", help="监听地址"),
    port: int = typer.Option(8765, help="监听端口"),
    token: str = typer.Option(
        "",
        envvar="LUMI_TOKEN",
        help="访问令牌；设置后客户端需在 ?token= 携带（公网部署务必设置）",
    ),
    exit_with_parent: bool = typer.Option(
        False,
        "--exit-with-parent",
        help="stdin 关闭（父进程退出）时自动退出；供 Electron sidecar 使用，防孤儿进程",
    ),
) -> None:
    """启动 desktop WebSocket 服务（供 Electron / web 前端连接）。"""
    # serve 是多项目网关：进程级配置层（全局层）恒钉在用户级 ~/.lumi，不随启动目录
    # 漂移——否则 dev sidecar 从 Lumi 仓库拉起时，仓库自己的 .lumi 会被发现链当成
    # 全局层，泄漏进所有项目的会话与项目主页。项目专属配置走会话级 project 层
    # （config_layers），显式 LUMI_CONFIG_DIR 仍最高优先（容器/测试用）。
    # 工具箱位置无需在此操心：bin_dir 自己就是机器级的（LumiConfig.toolbox_dir）。
    if not os.environ.get("LUMI_CONFIG_DIR"):
        from lumi.utils.config import get_config
        from lumi.utils.paths import lumi_home

        get_config(str(lumi_home()))

    import uvicorn

    from lumi.gateway.channels import ws

    if exit_with_parent:
        _watch_parent_exit()
    ws.app.state.token = token
    # 读完即删：bash / MCP 等子进程继承环境，别让它们拿到能驱动 agent 的令牌
    os.environ.pop("LUMI_TOKEN", None)
    import logging

    for name in ("uvicorn.error", "uvicorn.access"):
        logging.getLogger(name).addFilter(_redact_token)
    uvicorn.run(ws.app, host=host, port=port)


# ------------------------------------------------------------------
# 运维：升级自身 / 看现状 / 看日志。
# 进程的起停不在此列——那归拉起它的人（systemd / docker / 桌面应用 / 你自己的
# 终端），lumi 不做半套守护去跟他们抢。
# ------------------------------------------------------------------

_CANNOT_UPDATE = {
    "source": "这是源码（可编辑）安装，升级请用 git pull",
    "frozen": "这是桌面应用自带的后端，随应用一起更新，不单独升级",
    "docker": "这是 Docker 镜像，升级请 docker pull 后重建容器",
}


@app.command("update")
def update(
    check: Annotated[
        bool, typer.Option("--check", help="只查有没有新版，不安装")
    ] = False,
    target: Annotated[
        str,
        typer.Option("--version", help="装指定版本（同样用于回退到旧版）"),
    ] = "",
    port: Annotated[
        int, typer.Option(help="探测本机服务用的端口（判断要不要提示重启）")
    ] = 8765,
) -> None:
    """升级 Lumi 自身（PyPI 包 lumi-harness）。"""
    from lumi import __version__
    from lumi.ops import (
        check_service,
        install_kind,
        latest_version,
        run,
        upgrade_command,
    )

    kind = install_kind()
    if kind in _CANNOT_UPDATE:
        typer.echo(f"✗ {_CANNOT_UPDATE[kind]}", err=True)
        raise typer.Exit(1)

    latest = latest_version()
    if check:
        if not latest:
            typer.echo(f"当前 {__version__}；查不到 PyPI 最新版（网络不通？）")
        elif latest == __version__:
            typer.echo(f"已是最新 {__version__}")
        else:
            typer.echo(f"当前 {__version__} → 可升级到 {latest}")
        return

    if not target and latest and latest == __version__:
        typer.echo(f"已是最新 {__version__}")
        return

    # 探针必须跑在升级之前：升级会就地替换本进程所在的那个 venv，之后再触发任何
    # 延迟 import（探针要用的 websockets 就是）等于从一个刚被换掉的目录里加载模块。
    # 而升级本身不会停服务，先探后探结论一样。
    serving = check_service("127.0.0.1", port).running

    try:
        command = upgrade_command(kind, target)
    except RuntimeError as e:
        typer.echo(f"✗ {e}", err=True)
        raise typer.Exit(1) from e
    typer.echo(f"› 升级 {__version__} → {target or latest or '最新版'}（{kind}）")
    if run(command) != 0:
        typer.echo("✗ 升级失败，见上方输出", err=True)
        raise typer.Exit(1)
    typer.echo("✓ 升级完成")

    # 跑着的服务仍是旧代码，而 lumi 不知道该敲哪条重启命令（unit 名 / 容器名是你起的），
    # 所以只把事实说出来，不猜命令
    if serving:
        typer.echo(f"⚠ 127.0.0.1:{port} 上有服务在跑旧版代码，重启后新版才生效")


@app.command("status")
def status(
    host: Annotated[str, typer.Option(help="探测地址")] = "127.0.0.1",
    port: Annotated[int, typer.Option(help="探测端口")] = 8765,
    token: Annotated[
        str,
        typer.Option(
            envvar="LUMI_TOKEN",
            help="给了就多跑一条正向探针，验证服务真能干活",
        ),
    ] = "",
) -> None:
    """这台机的现状：版本、装法、数据目录、服务通不通。

    退出码给脚本用：0 = 服务在跑且鉴权生效，3 = 在跑但没设令牌（谁都能连），
    1 = 没在跑或异常。部署脚本据此判成败——只打印文字的"验证"拦不住任何东西。

    「无鉴权」故意跳过 2：click 用 2 表示用法错误，而**旧版 lumi 根本没有 status
    子命令**，敲上去正是退 2。占用 2 的话，一台装了旧版的机器会被脚本一口咬定
    「处于无鉴权状态」——诊断南辕北辙，还吓人。
    """
    from lumi import __version__
    from lumi.ops import check_service, install_kind, log_file
    from lumi.utils.paths import lumi_home

    typer.echo(f"版本      {__version__}（{install_kind()} 安装）")
    typer.echo(f"数据目录  {lumi_home()}")
    typer.echo(f"日志      {log_file()}")

    state = check_service(host, port, token)
    label = {
        "guarded": "运行中，令牌鉴权生效",
        "unguarded": "运行中，但⚠ 未设令牌",
        "down": "未在运行",
        "error": "异常",
    }[state.state]
    detail = f"（{state.detail}）" if state.detail else ""
    typer.echo(f"服务      ws://{host}:{port}  {label}{detail}")
    if state.state == "unguarded":
        typer.echo(
            "⚠ agent 的 bash 与文件工具直接作用于这台机器——公网可达的话，"
            "请用 --token 启动并套 TLS"
        )
        raise typer.Exit(3)
    if not state.running:
        raise typer.Exit(1)


@app.command("logs")
def logs(
    lines: Annotated[int, typer.Option("-n", "--lines", help="末尾行数")] = 50,
    follow: Annotated[
        bool, typer.Option("-f", "--follow", help="持续跟踪新日志")
    ] = False,
) -> None:
    """运行日志（<数据目录>/logs/Lumi.log）。"""
    from lumi import ops

    path = ops.log_file()
    if not path.exists():
        typer.echo(f"还没有日志：{path}", err=True)
        raise typer.Exit(1)

    for line in ops.tail(path, lines):
        typer.echo(line)
    if not follow:
        return
    try:
        for line in ops.follow(path):
            typer.echo(line)
    except KeyboardInterrupt:
        pass


# ------------------------------------------------------------------
# 环境工具箱：与 desktop「设置 → 环境」同一套 toolbox 实现的命令行入口。
# agent 在会话里自助装环境（经 LUMI_BIN 回调）与无 GUI 的 serve 机器都走这里。
# ------------------------------------------------------------------

env_app = typer.Typer(
    help="环境工具箱：工具链（uv / node / rg / officecli）的探测与安装"
)
app.add_typer(env_app, name="env")

_SOURCE_TEXT = {"system": "系统", "toolbox": "工具箱", "missing": "缺失"}


def _echo_tool(tool: dict) -> None:
    version = f" v{tool['version']}" if tool["version"] else ""
    line = f"{tool['name']}: {_SOURCE_TEXT[tool['source']]}{version} {tool['path']}"
    typer.echo(line.rstrip())


@env_app.command("status")
def env_status() -> None:
    """列出工具链状态（系统已有的永远优先，工具箱不产生影子副本）。"""
    from lumi.gateway.toolbox import status_all

    state = status_all()
    for tool in state["tools"]:
        _echo_tool(tool)
    typer.echo(f"工具箱目录: {state['bin_dir']}")


@env_app.command("install")
def env_install(
    tool: Annotated[
        str, typer.Argument(help="uv / node / rg / officecli；留空则装齐全部缺失项")
    ] = "",
) -> None:
    """下载安装工具链到工具箱目录（免 sudo、不碰系统全局；已装的跳过）。"""
    from lumi.gateway.toolbox import ALL_TOOLS, install_missing

    if tool and tool not in ALL_TOOLS:
        raise typer.BadParameter(f"未知工具: {tool}（可选：{' / '.join(ALL_TOOLS)}）")

    last_phase = ""

    def progress(phase: str, pct: float | None) -> None:
        # 只在阶段切换时打一行：百分比回调按 64KB 块触发，逐条打出来会淹没调用方
        nonlocal last_phase
        if phase != last_phase:
            last_phase = phase
            typer.echo(f"… {phase}")

    failed = False
    # 逐项装：一项失败不连累后面的
    for name in (tool,) if tool else ALL_TOOLS:
        try:
            (status,) = install_missing(progress, (name,))
        except Exception as e:
            # 下载失败（断网 / 代理 / GitHub 不可达）是常态，栈回溯对调用方没有信息量
            typer.echo(f"{name} 安装失败: {e}", err=True)
            failed = True
            continue
        _echo_tool(asdict(status))
    if failed:
        raise typer.Exit(1)


feishu_app = typer.Typer(
    help="飞书渠道：配置读写与接入体检（与 desktop 渠道页同一份数据）"
)
app.add_typer(feishu_app, name="feishu")

# 体检结果的行首记号。崩不崩由 _force_utf8_stdio 兜（写侧恒 UTF-8）；这里选
# √ / × 只为渲染——中文 Windows 的旧版控制台按 GBK 配字体，✓ U+2713 不在 GBK
# 字符集里，会掉成方框
_CHECK_MARKS = {"ok": "√", "warn": "!", "error": "×"}


def _parse_channel_field(name: str, raw: str) -> object:
    """key=value 预处理：只做 pydantic 做不了的两件事——未知字段当场拦（模型默认
    忽略多余 key，拼错会静默丢配置）、list[str] 逗号拆分。标量强转与校验交给
    save_feishu_bot 的 model_validate（非法值走「保存失败」出口）。
    """
    from lumi.gateway.channels.config import FeishuChannelConfig

    field = FeishuChannelConfig.model_fields.get(name)
    if field is None:
        known = ", ".join(FeishuChannelConfig.model_fields)
        raise typer.BadParameter(f"未知字段: {name}（可用：{known}）")
    if field.annotation == list[str]:
        return [item for item in raw.split(",") if item]
    return raw


def _select_bot(bots: list, bot: str) -> object:
    """按 --bot（id 或名字）选中一个机器人；恰有一个时可省略。"""
    if bot:
        matched = [b for b in bots if bot in (b.id, b.name)]
        if not matched:
            known = "、".join(f"{b.id}({b.name})" for b in bots) or "无"
            raise typer.BadParameter(f"没有 id/名字为 {bot} 的机器人（现有：{known}）")
        return matched[0]
    if len(bots) == 1:
        return bots[0]
    raise typer.BadParameter(
        "有多个机器人，需用 --bot <id或名字> 指定（lumi feishu config 可查看列表）"
    )


def _echo_bot(data: dict) -> None:
    secret = data["app_secret"]
    # ${ENV} 引用不是密文，打码反而藏掉唯一有用的信息；短密文露前缀等于全露
    if secret and not secret.startswith("${"):
        data["app_secret"] = secret[:6] + "…" if len(secret) > 10 else "（已设置）"
    for key, value in data.items():
        # 与写入语法往返一致：bool 显示 true/false、列表逗号连接，照抄即可改回去
        if isinstance(value, bool):
            value = "true" if value else "false"
        elif isinstance(value, list):
            value = ",".join(value)
        typer.echo(f"{key}: {value}")


@feishu_app.command("config")
def feishu_config(
    pairs: Annotated[
        list[str] | None,
        typer.Argument(
            help="key=value 逐个设置（如 app_id=cli_xxx enabled=true "
            "allow_from=ou_1,ou_2）；不传则显示全部机器人。app_secret=- 从 stdin 读入"
        ),
    ] = None,
    bot: Annotated[
        str, typer.Option("--bot", help="目标机器人（id 或名字）；只有一个时可省略")
    ] = "",
    new: Annotated[
        bool, typer.Option("--new", help="新建一个机器人（与 --bot 互斥）")
    ] = False,
) -> None:
    """读写飞书机器人配置（lumi.json 的 channels 分区，运行中的后端会自动应用）。

    一台机器可配多个机器人（每个绑定一个项目）：无参数列出全部；设置时恰有一个
    机器人可直接写，多个需 --bot 指定，--new 新建。
    """
    from lumi.gateway.channels import store

    bots = store.load_feishu_bots()
    if not pairs:
        if not bots:
            typer.echo("还没有配置飞书机器人：lumi feishu config --new app_id=… 新建")
        for i, b in enumerate(bots):
            if i:
                typer.echo("")
            _echo_bot(b.model_dump())
        typer.echo(f"配置文件: {store.config_path()}")
        return

    if new and bot:
        raise typer.BadParameter("--new 与 --bot 互斥")
    if new:
        data = {}
    else:
        data = _select_bot(bots, bot).model_dump()

    for pair in pairs:
        key, sep, value = pair.partition("=")
        if not sep:
            raise typer.BadParameter(f"应为 key=value 形式: {pair}")
        if key == "app_secret" and value == "-":
            value = sys.stdin.readline().strip()
        data[key] = _parse_channel_field(key, value)
    from lumi.gateway.channels.feishu.lark_profile import save_bot_synced

    # 校验 → 同步 lark-cli 身份 → 单次落盘（与 desktop save_channel 同一条路径）。
    # 同步 best-effort——lark-cli 缺失/旧版不挡保存，diagnose 兜底
    try:
        saved, notice = save_bot_synced(data)
    except Exception as e:
        # ValueError（启用未绑项目 / 项目或 app_id 撞已有机器人）带的是人话；
        # ValidationError 取首条即可定位
        typer.echo(f"保存失败: {e}", err=True)
        raise typer.Exit(1) from e
    if notice:
        typer.echo(f"提示：lark-cli 身份未同步（{notice}），详见 lumi feishu diagnose")
    typer.echo(
        f"已保存机器人「{saved.name}」({saved.id})；运行中的 Lumi 后端会在几秒内自动应用"
    )


@feishu_app.command("sync-skills")
def feishu_sync_skills() -> None:
    """把 lark-cli 内嵌的飞书技能包导出到各机器人绑定项目的 .lumi/skills/（按版本增量）。"""
    from lumi.gateway.channels import store
    from lumi.gateway.toolbox import sync_lark_skills

    workspaces = list(
        dict.fromkeys(b.workspace for b in store.load_feishu_bots() if b.workspace)
    )
    if not workspaces:
        typer.echo(
            "尚无绑定项目的机器人：先 lumi feishu config workspace=/项目路径", err=True
        )
        raise typer.Exit(1)
    for workspace in workspaces:
        try:
            updated = sync_lark_skills(None, workspace)
        except RuntimeError as e:
            typer.echo(str(e), err=True)
            raise typer.Exit(1) from e
        typer.echo(f"已同步 {updated} 个技能到 {workspace}/.lumi/skills")


@feishu_app.command("diagnose")
def feishu_diagnose() -> None:
    """接入体检（逐机器人）：本地环境 + 凭证 / 权限 / 事件 / 发布，任一 error 则退出码非零。

    妙记已启用时追加妙记四项（lark-cli 配置 / 用户授权 / 妙记权限 / 事件订阅）。
    """
    import asyncio

    from lumi.gateway.channel_rpc import diagnose_bot
    from lumi.gateway.channels import store

    bots = store.load_feishu_bots()
    if not bots:
        typer.echo("还没有配置飞书机器人", err=True)
        raise typer.Exit(1)
    failed = False

    # 机器人之间、每机器人的三组体检之间都互相独立（各自 spawn lark-cli 子进程 /
    # 走开放平台网络）：全部并发跑、按序打印——逐机器人串行要 N×2-6s。
    # 体检清单的组装与 desktop RPC 共用 diagnose_bot，CLI 只负责并发编排与打印。
    async def _all() -> list[list[dict]]:
        return await asyncio.gather(
            *(diagnose_bot(cfg, minutes=cfg.minutes_enabled) for cfg in bots)
        )

    results = list(zip(bots, asyncio.run(_all()), strict=True))
    for i, (cfg, checks) in enumerate(results):
        if i:
            typer.echo("")
        if len(bots) > 1:
            typer.echo(f"── {cfg.name} ({cfg.id}) ──")
        for check in checks:
            detail = " ".join(filter(None, [check["detail"], check["emphasis"]]))
            mark = _CHECK_MARKS[check["tone"]]
            typer.echo(f"[{mark}] {check['name']}" + (f"  {detail}" if detail else ""))
            for label, key in (
                ("链接", "fix_url"),
                ("提示", "fix_note"),
                ("命令", "fix_cmd"),
            ):
                if check[key]:
                    typer.echo(f"    {label}: {check[key]}")
        failed = failed or any(c["tone"] == "error" for c in checks)
    if failed:
        raise typer.Exit(1)


# ------------------------------------------------------------------
# MCP 服务器配置：与 desktop「MCP 面板」同一份数据（mcp_server.json 两层）。
# agent 在会话里自助接 MCP（lumi-config 技能经 LUMI_BIN 回调）与无 GUI 机器都走这里。
# 运行中的会话轮首自查配置变化（refresh_pool_config），写完即可用、不必重启。
# ------------------------------------------------------------------

mcp_app = typer.Typer(
    help="MCP 服务器配置（与 desktop MCP 面板同一份数据；运行中的会话下一条消息生效）"
)
app.add_typer(mcp_app, name="mcp")

_SCOPES = ("global", "project")
# HTTP 类 transport 的 CLI 别名 → adapter 名（stdio 不在此表：按有无 URL 天然分流）
_HTTP_TRANSPORTS = {"http": "streamable_http", "sse": "sse"}


def _mcp_project_dir(scope: str, project: str) -> Path | None:
    """按 scope 解析项目根（读写共用）；project 缺省取当前目录（会话的 shell 就在项目根）。"""
    from lumi.gateway.mcp_rpc import resolve_project_dir

    if scope not in _SCOPES:
        raise typer.BadParameter(f"scope 只能是 {' / '.join(_SCOPES)}")
    return resolve_project_dir(scope, project or ".")


def _mcp_path(scope: str, project: str) -> Path:
    """按 scope 解析配置文件路径。"""
    from lumi.gateway.mcp_rpc import server_config_path

    return server_config_path(scope, _mcp_project_dir(scope, project))


def _mcp_read(path: Path) -> dict:
    """宽松读（list/get/test 与 remove 定位用）：损坏当空处理，不阻断查看。"""
    from lumi.gateway.mcp_rpc import read_servers_lenient

    return read_servers_lenient(path)


def _mcp_write(scope: str, project: str, name: str, config: dict | None) -> Path:
    """单个 server 的写入（``config=None`` 即删除）：与 desktop RPC 共用
    ``upsert_server``（严格读防抹除 + 原子写 0o600），CLI 只负责把错误转成退出码。"""
    from lumi.gateway.mcp_rpc import upsert_server

    try:
        path, _ = upsert_server(scope, _mcp_project_dir(scope, project), name, config)
    except ValueError as e:
        typer.echo(f"写入失败: {e}", err=True)
        raise typer.Exit(1) from e
    return path


def _mcp_save(scope: str, project: str, name: str, config: dict) -> None:
    path = _mcp_write(scope, project, name, config)
    typer.echo(f"已保存 {name} → {path}")
    typer.echo("运行中的会话自下一条消息起生效；可先 lumi mcp test 验证连接")


def _pairs_to_dict(items: list[str], sep: str, what: str) -> dict[str, str]:
    """['K=V', ...] → dict，缺分隔符当场拦，键值两侧空白去除。"""
    out: dict[str, str] = {}
    for item in items:
        key, s, value = item.partition(sep)
        if not s or not key.strip():
            raise typer.BadParameter(f"{what} 应为 KEY{sep}VALUE 形式: {item}")
        out[key.strip()] = value.strip()
    return out


_SCOPE_OPT = typer.Option(
    "project", "--scope", "-s", help="global / project（默认项目层）"
)
_PROJECT_OPT = typer.Option("", "--project", help="项目根目录（默认当前目录）")


@mcp_app.command("add", context_settings={"allow_interspersed_args": False})
def mcp_add(
    name: Annotated[str, typer.Argument(help="服务器名")],
    command_or_url: Annotated[
        str, typer.Argument(help="stdio 启动命令，或 http(s):// 地址")
    ],
    args: Annotated[
        list[str] | None,
        typer.Argument(help="stdio 命令参数（选项须放在 name 之前，或用 -- 分隔）"),
    ] = None,
    scope: str = _SCOPE_OPT,
    project: str = _PROJECT_OPT,
    env: Annotated[
        list[str] | None,
        typer.Option("--env", "-e", help="stdio 环境变量 KEY=VALUE，可重复"),
    ] = None,
    header: Annotated[
        list[str] | None,
        typer.Option("--header", "-H", help="HTTP 头 'Key: Value'，可重复"),
    ] = None,
    transport: Annotated[
        str, typer.Option("--transport", "-t", help="http / sse（默认 URL 走 http）")
    ] = "",
) -> None:
    """添加 MCP 服务器：URL 走 HTTP/SSE，其余按 stdio 命令处理。"""
    # 容忍 claude mcp 风格的 `--` 分隔符：allow_interspersed_args=False 下它不再被
    # click 消费而是漏成字面量，出现在命令位或参数首位都剥掉
    cmd_args = list(args or [])
    if command_or_url == "--" and cmd_args:
        command_or_url, cmd_args = cmd_args[0], cmd_args[1:]
    if cmd_args and cmd_args[0] == "--":
        cmd_args = cmd_args[1:]

    if command_or_url.startswith(("http://", "https://")):
        if transport and transport not in _HTTP_TRANSPORTS:
            raise typer.BadParameter(
                f"URL 服务器的 transport 只能是 {' / '.join(_HTTP_TRANSPORTS)}"
            )
        config: dict = {
            "url": command_or_url,
            "transport": _HTTP_TRANSPORTS.get(transport, "streamable_http"),
        }
        if header:
            config["headers"] = _pairs_to_dict(header, ":", "--header")
    else:
        if transport and transport != "stdio":
            raise typer.BadParameter("非 URL 即 stdio 命令，--transport 无需指定")
        config = {
            "command": command_or_url,
            "args": cmd_args,
            "transport": "stdio",
        }
        if env:
            config["env"] = _pairs_to_dict(env, "=", "--env")
    _mcp_save(scope, project, name, config)


@mcp_app.command("add-json")
def mcp_add_json(
    name: Annotated[str, typer.Argument(help="服务器名")],
    json_config: Annotated[
        str,
        typer.Argument(
            help='服务器配置 JSON，如 \'{"command":"npx","args":["-y","x"]}\''
        ),
    ],
    scope: str = _SCOPE_OPT,
    project: str = _PROJECT_OPT,
) -> None:
    """以 JSON 原样添加（适合照抄各 server README 里的 mcpServers 片段）。"""
    try:
        config = json.loads(json_config)
    except json.JSONDecodeError as e:
        raise typer.BadParameter(f"JSON 解析失败: {e}") from e
    if not isinstance(config, dict):
        raise typer.BadParameter("配置须是 JSON 对象")
    _mcp_save(scope, project, name, config)


def _server_summary(cfg: dict) -> str:
    """单行摘要：url 或 command+args，禁用条目标注。"""
    if not isinstance(cfg, dict):
        return str(cfg)
    if cfg.get("url"):
        text = str(cfg["url"])
        if cfg.get("transport") == "sse":
            text += " (sse)"
    else:
        text = " ".join([str(cfg.get("command", "")), *map(str, cfg.get("args", []))])
    if cfg.get("disabled") is True:
        text += "（已禁用）"
    return text


@mcp_app.command("list")
def mcp_list(project: str = _PROJECT_OPT) -> None:
    """分层列出 MCP 服务器（全局 + 项目；项目同名覆盖全局）。"""
    for scope in _SCOPES:
        path = _mcp_path(scope, project)
        servers = _mcp_read(path)
        typer.echo(f"[{scope}] {path}")
        if not servers:
            typer.echo("  (无)")
        for name, cfg in servers.items():
            typer.echo(f"  {name}: {_server_summary(cfg)}")


def _mcp_lookup(name: str, project: str) -> tuple[str, dict] | None:
    """按合并语义找 server：项目层优先，返回 (所在层, 原始配置)。"""
    for scope in reversed(_SCOPES):  # project 先查（同名覆盖全局）
        servers = _mcp_read(_mcp_path(scope, project))
        if name in servers:
            return scope, servers[name]
    return None


@mcp_app.command("get")
def mcp_get(
    name: Annotated[str, typer.Argument(help="服务器名")],
    project: str = _PROJECT_OPT,
) -> None:
    """查看单个服务器的生效配置（项目层覆盖全局层）。"""
    found = _mcp_lookup(name, project)
    if found is None:
        typer.echo(f"未找到: {name}", err=True)
        raise typer.Exit(1)
    scope, cfg = found
    typer.echo(f"[{scope}] {_mcp_path(scope, project)}")
    typer.echo(json.dumps(cfg, ensure_ascii=False, indent=2))


@mcp_app.command("remove")
def mcp_remove(
    name: Annotated[str, typer.Argument(help="服务器名")],
    scope: Annotated[
        str, typer.Option("--scope", "-s", help="global / project；两层同名时必须指定")
    ] = "",
    project: str = _PROJECT_OPT,
) -> None:
    """删除 MCP 服务器（未指定 --scope 时自动定位所在层）。"""
    layers = (
        [scope]
        if scope
        else [s for s in _SCOPES if name in _mcp_read(_mcp_path(s, project))]
    )
    if len(layers) > 1:
        typer.echo(f"{name} 在 global 与 project 两层都有，请指定 --scope", err=True)
        raise typer.Exit(1)
    if not layers or name not in _mcp_read(_mcp_path(layers[0], project)):
        typer.echo(f"未找到: {name}", err=True)
        raise typer.Exit(1)
    _mcp_write(layers[0], project, name, None)
    typer.echo(f"已从 {layers[0]} 层删除 {name}")


@mcp_app.command("test")
def mcp_test(
    name: Annotated[str, typer.Argument(help="服务器名")],
    project: str = _PROJECT_OPT,
) -> None:
    """连接测试：临时连一次已保存的服务器，列出其能力后断开（不影响会话池）。"""
    import asyncio

    found = _mcp_lookup(name, project)
    if found is None:
        typer.echo(f"未找到: {name}", err=True)
        raise typer.Exit(1)

    from lumi.agents.tools.providers.mcp import test_mcp_server

    result = asyncio.run(test_mcp_server(found[1]))
    if not result["ok"]:
        typer.echo(
            f"[{_CHECK_MARKS['error']}] {name} 连接失败: {result['error']}", err=True
        )
        raise typer.Exit(1)
    server = result["server"]
    typer.echo(
        f"[{_CHECK_MARKS['ok']}] {name} 连接成功: {server['name']} v{server['version']}"
        f"（{result['latency_ms']}ms）"
    )
    for kind, items in (
        ("工具", result["tools"]),
        ("提示", result["prompts"]),
        ("资源", result["resources"]),
    ):
        if items:
            names = ", ".join(i.get("name") or i.get("uri", "") for i in items)
            typer.echo(f"  {kind} {len(items)} 个: {names}")


def _export_lumi_bin() -> None:
    """把本 CLI 的可执行入口暴露为 ``LUMI_BIN``，供 agent 子进程回调（根回调里与 inject_path 一起调）。

    打包版后端躺在 app 的 resources 目录里、不在 PATH 上，agent 的 shell 无从定位它；
    dev 下则是 venv 里的 lumi 脚本。

    子进程的**配置目录**不在这里传：显式 ``LUMI_CONFIG_DIR``（容器/测试）本就随环境
    继承下去，没设时父子各自 ``_pin_user_config_dir`` 钉到同一个 ``~/.lumi``。硬导出
    反而会波及所有子进程——嵌套的 ``lumi -p`` 会被钉在 ``~/.lumi``，丢掉它本该发现的
    项目 ``.lumi/``（prompts / skills / agents）。
    """
    os.environ["LUMI_BIN"] = os.path.abspath(
        sys.executable if getattr(sys, "frozen", False) else sys.argv[0]
    )


def _watch_parent_exit() -> None:
    """守望 stdin：收到 ``shutdown`` 行即优雅停机；读到 EOF（父进程死亡）即整体退出。

    正常退出时桌面端先发 ``shutdown``、等本进程走完 lifespan（drain 在跑的轮，
    checkpoint 停在完整的 super-step 边界）再退；给 SIGINT 而不是直接退出，就是
    借 uvicorn 自己的停机流程——跨平台（Windows 上没法从外部给 sidecar 发 SIGTERM
    式的软信号）。EOF 分支兜崩溃 / 强杀：孤儿 sidecar 会与新实例抢同一 checkpoint
    数据库，把会话读写悬挂成「会话打不开」，此时父进程已死，os._exit 立即退出。
    """
    import os
    import signal
    import threading

    def _watch() -> None:
        # 直接读 fd 而不经 sys.stdin.buffer：停机收尾时本线程还阻塞在读上，带缓冲的
        # reader 持着锁会让解释器退出时 abort（Fatal Python error: _enter_buffered_busy）
        fd = sys.stdin.fileno()
        try:
            while chunk := os.read(fd, 4096):
                if b"shutdown" in chunk:
                    signal.raise_signal(signal.SIGINT)
        except OSError:
            pass
        os._exit(0)

    threading.Thread(target=_watch, daemon=True, name="parent-watch").start()


def _run_headless(
    prompt: str, *, privileged: bool = False, accept_edits: bool = False
) -> None:
    """非交互模式：调用 Agent 输出结果后退出。"""
    import asyncio

    from lumi.gateway.bridge import AgentBridge, EventKind

    # 不带开关时按全局「无人值守审批模式」（命令行上没人应答审批，见 nodes.is_use_tool）
    if privileged:
        tool_mode = "privileged"
    elif accept_edits:
        tool_mode = "accept_edits"
    else:
        tool_mode = "default"

    async def _execute() -> None:
        # 注入 config.json 中的环境变量（API key 等）
        from lumi.utils.config import get_config

        get_config().apply_env()

        bridge = AgentBridge()
        try:
            # 单轮即退、无下一轮自愈：冷池等 MCP 工具就位后再建 agent。
            # interactive=False：无人应答，需人工审批的直接自动拒绝，不永久挂起
            await bridge.initialize(wait_mcp=True, interactive=False)
            async for evt in bridge.stream_response(prompt, tool_mode=tool_mode):
                # 只输出主 agent 的正文：子代理（parent_run_id 非空）的流式内容不外显
                if (
                    evt.kind == EventKind.MESSAGE_DELTA
                    and evt.text
                    and not evt.parent_run_id
                ):
                    sys.stdout.write(evt.text)
                    sys.stdout.flush()
                elif evt.kind == EventKind.ERROR:
                    sys.stderr.write(f"\n错误: {evt.error}\n")
                    sys.exit(1)
        finally:
            await bridge.close()
        # 结尾换行
        sys.stdout.write("\n")

    asyncio.run(_execute())


def _ensure_ca_bundle() -> None:
    """OpenSSL 默认 CA 路径失效时回退到 certifi。

    PyInstaller 冻结产物里这个路径是**构建机**上的位置（CI runner），装到用户机上必然
    不存在，`ssl.create_default_context()` 于是一张 CA 都加载不到，任何证书链都被判成
    不可信。表现极具迷惑性：requests/httpx 显式用 certifi 故 HTTP 调用全部正常，只有
    走 ssl 默认上下文的连接失败——飞书 WS（lark SDK 不传 ssl 参数）就一直卡在「连接中」，
    而同一份代码 dev 模式跑完全正常（系统 Python 的路径在本机真实存在）。

    只在 cafile 与 capath 双双失效时兜底，dev 与容器环境取值不变；显式设过 SSL_CERT_FILE
    则尊重。capath 也要看——有的系统只靠证书目录建立信任（且可能已被灌入企业自签 CA），
    仅凭 cafile 缺失就改判 certifi 会把系统信任库整个换掉。
    """
    import ssl

    if os.environ.get("SSL_CERT_FILE"):
        return
    paths = ssl.get_default_verify_paths()
    if os.path.exists(paths.openssl_cafile or "") or os.path.isdir(
        paths.openssl_capath or ""
    ):
        return
    import certifi

    os.environ["SSL_CERT_FILE"] = certifi.where()


def _force_utf8_stdio() -> None:
    """标准流恒定 UTF-8。

    Windows 上 stdout 被管道接走时（desktop 拉 ``lumi serve``、agent 的 shell 跑
    ``lumi feishu diagnose``）编码退回 locale——简中机器即 GBK，输出任何不在 GBK 字符集
    的字符会直接 UnicodeEncodeError 崩掉整条命令。而读侧（shell_session / toolbox /
    minutes）本就一律按 UTF-8 解码，写侧跟上才自洽。真实控制台的 stdout 早已是 UTF-8，
    此处等同空操作。errors 兜住冻结产物等拿不到 UTF-8 的边角情形。
    """
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def main() -> None:
    """CLI 主入口。"""
    _force_utf8_stdio()
    _ensure_ca_bundle()
    app()


if __name__ == "__main__":
    main()
