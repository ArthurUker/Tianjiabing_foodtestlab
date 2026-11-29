# 胶体金无定位板识别核心基座（D1 closure-v2）服务端部署指南

本指南面向服务器端运维 / AI 部署助手，说明如何在不改动前端页面、Node 路由、数据库结构或执行 `npm run build` 的前提下，将无定位板胶体金识别核心基座 `d1-closure-field-trial-20261129-v2` 作为 `COLLOIDAL_RECOGNIZER_HOME` 的原位替换运行时部署到生产服务器（Ubuntu x86_64）。

> **安全与隔离原则**
> - 原运行时目录 `/mnt/datadisk0/foodsentinel/recognizer` 保持原样不动，作为 3 秒回滚基线。
> - 新建独立版本目录 `/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2` 安装与冒烟。
> - 不读取、不打印、不修改 `backend/.env` 中的密钥、JWT 或数据库连接串。

---

## 1. 只读预检（不改动生产状态）

在目标服务器上确认系统架构、Python 版本、可用内存、数据盘空间及当前服务状态：

```bash
uname -m                                   # 预期: x86_64
python3 --version                          # 预期: Python 3.10+
free -m                                    # 确认可用物理内存与 Swap 余量
df -h /mnt/datadisk0                       # 确认数据盘有 >= 2 GB 可用空间
systemctl status foodsentinel-api --no-pager
```

备份当前胶体金 `systemd` drop-in 配置（只读查看或复制到 `/tmp` 备份，不读取 `backend/.env`）：

```bash
sudo cp /etc/systemd/system/foodsentinel-api.service.d/colloidal.conf \
  /tmp/colloidal.conf.bak.$(date +%Y%m%d%H%M%S)
cat /etc/systemd/system/foodsentinel-api.service.d/colloidal.conf
```

---

## 2. 拉取最新代码（`/opt/foodsentinel`）

```bash
cd /opt/foodsentinel
git status -sb
git pull origin Product_tencent_CVM
```

确认以下核心适配器文件已到位：
- `backend/recognizer/d1_worker.py`
- `backend/recognizer/d1_server_adapter.py`

> 说明：本次仅为 `COLLOIDAL_RECOGNIZER_HOME` Python 算法基座原位替换，不涉及前端静态资源或 Prisma 数据库迁移，无需执行 `npm run build` 或 `prisma migrate`。

---

## 3. 准备独立运行时目录（`/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2`）

### 3.1 核验并解压模型权重包

假设已将封存模型包上传至 `/tmp/d1-closure-20261129-v2-bundle.tgz`：

```bash
TARGET=/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2
sudo mkdir -p "$TARGET"/{core,bundle}
sudo tar -xzf /tmp/d1-closure-20261129-v2-bundle.tgz -C "$TARGET/bundle"
```

核验 `bundle.json` 的 SHA-256 必须与封存指纹完全一致：

```bash
sha256sum "$TARGET/bundle/bundle.json"
# 预期输出:
# ed017fd4226714702f30e09bba92fb4c6cc4f867987496225fae12a0b99428ea
```

### 3.2 复制服务端适配入口

```bash
sudo cp /opt/foodsentinel/backend/recognizer/d1_worker.py "$TARGET/worker.py"
sudo cp /opt/foodsentinel/backend/recognizer/d1_server_adapter.py "$TARGET/core/d1_server_adapter.py"
```

### 3.3 安装隔离 Python CPU 依赖

创建独立虚拟环境（不污染系统 Python 与旧运行时）：

```bash
sudo python3 -m venv "$TARGET/venv"
sudo "$TARGET/venv/bin/pip" install --upgrade pip
sudo "$TARGET/venv/bin/pip" install \
  numpy==2.2.5 \
  scipy==1.14.1 \
  pillow==11.3.0 \
  opencv-python-headless==4.11.0.86 \
  "onnxruntime>=1.19,<2"
```

*(若服务器无外网或需离线安装，可使用 `--no-index --find-links <wheelhouse_dir>` 指向离线轮子目录安装相同版本。)*

设置权限与属主：

```bash
sudo chown -R foodsentinel:foodsentinel "$TARGET"
sudo chmod -R a+rX "$TARGET"
```

---

## 4. 离线冒烟测试（切换线上流量前必做）

### 4.1 `ready / ping-pong` 与权重哈希校验

```bash
echo '{"id":"smoke-ping","op":"ping"}' | \
  sudo -u foodsentinel env \
  COLLOIDAL_RECOGNIZER_HOME="$TARGET" \
  "$TARGET/venv/bin/python" -s -B "$TARGET/worker.py"
```

预期返回两行 JSON，包含：
- `{"ready": true}`
- `{"id": "smoke-ping", "pong": true, "bundle_id": "d1-closure-field-trial-20261129-v2", "core_patch": "d1-closure-field-trial-20261129-v2"}`

### 4.2 单图推理冒烟与内存峰值检查

使用任意一张测试图（或 `/opt/foodsentinel` 现有测试图，不修改原图）执行一次端到端推理，确认 `version` 为 `"project-marker-quality-20261018-v5"` 且单进程峰值 RSS 约 `650~700 MiB`：

```bash
python3 -c '
import json, subprocess
req = {"id": "smoke-img", "path": "/tmp/test-card.jpg", "projectId": "carbofuran", "mode": "auto"}
p = subprocess.run(
    ["sudo", "-u", "foodsentinel", "env",
     "COLLOIDAL_RECOGNIZER_HOME=/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2",
     "/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2/venv/bin/python",
     "-s", "-B", "/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2/worker.py"],
    input=json.dumps(req) + "\n", text=True, capture_output=True, check=True
)
print(p.stdout)
'
```

---

## 5. 原子切换 `systemd` 配置与内存保护

> **关键保护**：单常驻 ONNX 推理进程在 Linux x86_64 下 RSS 约 `663 MiB`，加上 Node 主进程（约 `70~150 MiB`）会接近原 `1024M` 上限。务必同步将 `MemoryMax` 调整为 `1536M` 并保持 `COLLOIDAL_RECOGNIZER_CONCURRENCY=1`。

更新 `/etc/systemd/system/foodsentinel-api.service.d/colloidal.conf`：

```ini
[Service]
MemoryMax=1536M
Environment=COLLOIDAL_PHOTO_DIR=/mnt/datadisk0/foodsentinel/data/colloidal-originals
Environment=COLLOIDAL_RECOGNIZER_HOME=/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2
Environment=COLLOIDAL_RECOGNIZER_PYTHON=/mnt/datadisk0/foodsentinel/recognizer-d1-20261129-v2/venv/bin/python
Environment=COLLOIDAL_RECOGNIZER_CONCURRENCY=1
Environment=COLLOIDAL_RECOGNIZER_MAX_QUEUE=50
```

重载并平滑重启服务：

```bash
sudo systemctl daemon-reload
sudo systemctl restart foodsentinel-api
```

立即核验服务状态与本地健康检查：

```bash
systemctl show foodsentinel-api -p ActiveState,SubState,MainPID,MemoryCurrent,MemoryMax
curl -fsS http://127.0.0.1:3002/api/health || curl -fsS http://127.0.0.1:3002/health
```

---

## 6. 3 秒回滚预案

如现场出现任何异常，只需将 `colloidal.conf` 指回原 `recognizer` 目录并重启即可（旧目录全程未动）：

```ini
[Service]
MemoryMax=1024M
Environment=COLLOIDAL_PHOTO_DIR=/mnt/datadisk0/foodsentinel/data/colloidal-originals
Environment=COLLOIDAL_RECOGNIZER_HOME=/mnt/datadisk0/foodsentinel/recognizer
Environment=COLLOIDAL_RECOGNIZER_CONCURRENCY=1
Environment=COLLOIDAL_RECOGNIZER_MAX_QUEUE=50
```

```bash
sudo systemctl daemon-reload
sudo systemctl restart foodsentinel-api
```
