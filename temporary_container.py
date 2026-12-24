"""Explicit, one-shot Linux container jobs. No automatic pull or workspace mount."""
import re
import shutil
import subprocess
import threading
import time
from uuid import uuid4
from checkpoint import RunPaused


def invocation(exe, name, text):
    image, _, command = text.strip().partition(" ")
    if not re.fullmatch(r"[a-z0-9][a-z0-9._/:-]{0,180}", image) or not command.strip() or len(command)>16000:
        raise ValueError("用法  /docker 本地镜像 命令，例如 /docker python:3.12-alpine python -V")
    return [exe, "run", "--rm", "--pull=never", "--name", name,
            "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--pids-limit=96", "--cpus=1", "--memory=512m", "--user=65534:65534",
            "--tmpfs=/work:rw,nosuid,nodev,size=64m,mode=1777", "--workdir=/work",
            "--env=HOME=/work", "--env=TMPDIR=/work", "--entrypoint=/bin/sh", image, "-c", command]


def execute(text, stop, approve):
    exe = shutil.which("docker")
    if not exe:
        raise ValueError("没有找到 Docker CLI。请安装并启动 Docker Desktop（Linux 容器），然后重启 SG Harness。未在本机执行命令。")
    opts = dict(creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0), stdin=subprocess.DEVNULL)
    if not text.strip():
        result = subprocess.run([exe,"image","ls","--format","{{.Repository}}:{{.Tag}}"],
                                timeout=10, capture_output=True, **opts)
        if result.returncode:
            raise ValueError("无法访问 Docker 引擎，请检查 Docker Desktop 和当前 Docker 上下文")
        return "可用本地镜像\n"+(result.stdout.decode(errors="replace")[:4096] or "无，请先准备带 /bin/sh 的 Linux 镜像")+"\n用法  /docker 镜像 命令"
    name = "sg-task-"+uuid4().hex
    args = invocation(exe,name,text)
    if not approve(text,"在当前 Docker 引擎运行一次性容器 · 无网络、无工作区挂载、120 秒后超时"):
        raise ValueError("已取消容器任务")
    if stop.is_set():
        raise RunPaused("已停止")
    proc = subprocess.Popen(args,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,**opts)
    output = bytearray()
    def read():
        while chunk := proc.stdout.read(8192):
            if len(output)<32768:
                output.extend(chunk[:32768-len(output)])
    reader = threading.Thread(target=read, daemon=True)
    reader.start()
    deadline = time.monotonic()+120
    try:
        while proc.poll() is None:
            if stop.wait(.15) or time.monotonic()>=deadline:
                raise RunPaused("容器任务已停止或超时")
        reader.join(2)
        result=output.decode("utf8",errors="replace")
        if len(output)>=32768:
            result+="\n（输出已截断）"
        if proc.returncode:
            return f"[exit_code={proc.returncode}] "+result
        return result or "容器已退出 · exit 0"
    finally:
        if proc.poll() is None:
            proc.kill()
            proc.wait(timeout=5)
            subprocess.run([exe,"rm","-f",name],timeout=10,capture_output=True,**opts)
        reader.join(2)
        proc.stdout.close()
