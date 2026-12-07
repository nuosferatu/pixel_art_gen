"""像素艺术生成器的本地服务。

托管 web/ 下的静态页面，把生成、修改请求转发给 MiniMax，并为每张原图生成像素图。
API key 从环境变量 MINIMAX_API_KEY 读取，不会下发到浏览器。

依赖：Pillow。
运行：python server.py [端口]
"""

import base64
import json
import os
import shutil
import struct
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

try:
    from PIL import Image
except ImportError:
    Image = None

ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "web"
OUTPUT_DIR = ROOT / "outputs"
HISTORY_NAME = "history.json"
ORIGINAL_NAME = "original.png"
INPUTS_DIR_NAME = "inputs"
REFS_DIR_NAME = "refs"
META_NAME = "meta.json"
STATE_NAME = "state.json"

BASE_URL = os.environ.get("MINIMAX_BASE_URL", "https://api.minimax.cn/v1").rstrip("/")
DEEPSEEK_BASE_URL = os.environ.get("DEEPSEEK_BASE_URL", "https://api.deepseek.com").rstrip("/")
DEEPSEEK_MODEL = os.environ.get("DEEPSEEK_MODEL", "deepseek-chat").strip() or "deepseek-chat"
DEEPSEEK_TIMEOUT = 15
MODEL_OPTIONS = [
    {"id": "MiniMax-H3-Image", "label": "MiniMax H3"},
    {"id": "MiniMax-H3-Image-Highspeed", "label": "MiniMax H3 Fast"},
]
IMAGE_MODELS = [option["id"] for option in MODEL_OPTIONS]
IMAGE_MODEL = MODEL_OPTIONS[0]["id"]
REQUEST_TIMEOUT = 600
# 请求里可能带 base64 的参考图；MiniMax 限制请求体总大小不超过 64 MiB。
MAX_BODY_BYTES = 80 * 1024 * 1024
MAX_REFERENCE_IMAGES = 16

# 生成时只选画面比例，对应一个固定的请求尺寸。
# H3 要求输出面积在 655,360 ~ 20,000,000 像素之间，宽高比在 1:3 ~ 3:1 之间。
# 请求尺寸是下面所有同比例目标尺寸的整数倍，像素化时每格大小是整数。
SHAPE_OPTIONS = {
    "1:1": {"label": "Square 1:1", "label_zh": "正方形 1:1", "output_size": "1024x1024"},
    "1:2": {"label": "Tall 1:2", "label_zh": "竖版 1:2", "output_size": "768x1536"},
    "2:1": {"label": "Wide 2:1", "label_zh": "横版 2:1", "output_size": "1536x768"},
}

# 像素图的目标尺寸。每张原图会生成所有与它比例一致的像素图。
TARGET_SIZES = [
    {"width": 16, "height": 16},
    {"width": 32, "height": 32},
    {"width": 64, "height": 64},
    {"width": 16, "height": 32},
    {"width": 32, "height": 64},
    {"width": 32, "height": 16},
    {"width": 64, "height": 32},
]

# 首页可选的风格/主体/视角关键字标签。未选择时只保留适合像素化的基础画风约束，不强制 Q 版角色或纯色背景。
PROMPT_TAGS = [
    {
        "id": "chibi",
        "label": "Chibi",
        "label_zh": "Q 版",
        "description": "Big-head chibi proportions with exaggerated features",
        "description_zh": "头大身小的 Q 版夸张比例",
        "prompt": "Q 版夸张比例：头大身小，眼睛、嘴等五官画得大而简单，手脚粗短但清楚可辨。",
    },
    {
        "id": "character",
        "label": "Character",
        "label_zh": "游戏角色",
        "description": "Full playable or hero character sprite",
        "description_zh": "完整人物或主角精灵",
        "prompt": "主体为游戏角色，人物造型完整、姿态清楚，服装和特征明确。",
    },
    {
        "id": "npc",
        "label": "NPC",
        "label_zh": "NPC",
        "description": "Town villager, merchant, or supporting NPC",
        "description_zh": "城镇村民、商人等 NPC 角色",
        "prompt": "主体为游戏 NPC 角色，造型有职业辨识度、站姿自然，便于融入场景或对话。",
    },
    {
        "id": "creature",
        "label": "Creature",
        "label_zh": "怪物 / 生物",
        "description": "Monster, enemy, pet, or animal sprite",
        "description_zh": "敌人、魔物、宠物或动物",
        "prompt": "主体为游戏怪物或生物，外形与特征夸张鲜明、轮廓易辨认。",
    },
    {
        "id": "portrait",
        "label": "Portrait",
        "label_zh": "头像 / 立绘",
        "description": "Character avatar or bust for dialogue UI",
        "description_zh": "角色头像、胸像或对话半身像",
        "prompt": "画面为角色头像或胸像，聚焦头部与肩部表情特征，适合头像框或对话框展示。",
    },
    {
        "id": "icon",
        "label": "Game Icon",
        "label_zh": "游戏图标",
        "description": "Compact, readable general game icon",
        "description_zh": "紧凑醒目的通用游戏图标",
        "prompt": "作为游戏图标设计，造型紧凑醒目、轮廓辨识度高，适合缩小后辨认。",
    },
    {
        "id": "skill_icon",
        "label": "Skill Icon",
        "label_zh": "技能图标",
        "description": "Ability, spell, or status icon",
        "description_zh": "技能、魔法或状态图标",
        "prompt": "作为游戏技能或魔法图标设计，中心主体突出、视觉张力强，适合方形图标框展示。",
    },
    {
        "id": "ui_element",
        "label": "UI Element",
        "label_zh": "UI 元素",
        "description": "Button, panel, badge, or HUD component",
        "description_zh": "按钮、面板、徽章、血条等界面组件",
        "prompt": "作为游戏界面 UI 元素设计，结构规整对称、边缘清晰利落、层次分明。",
    },
    {
        "id": "weapon",
        "label": "Weapon",
        "label_zh": "武器",
        "description": "Sword, staff, bow, or firearm asset",
        "description_zh": "刀剑、法杖、弓箭、枪械等武器",
        "prompt": "主体为游戏武器，结构清晰、握柄与刃部等关键特征放大加粗，一眼可辨。",
    },
    {
        "id": "armor",
        "label": "Armor / Gear",
        "label_zh": "防具 / 装备",
        "description": "Armor, helmet, shield, or accessory",
        "description_zh": "护甲、头盔、盾牌、饰品等装备",
        "prompt": "主体为游戏防具或装备，外形完整对称、关键结构与材质色块区分清晰。",
    },
    {
        "id": "item",
        "label": "Item / Prop",
        "label_zh": "道具 / 物品",
        "description": "Potion, chest, coin, or collectible item",
        "description_zh": "药水、宝箱、金币、材料等物品",
        "prompt": "主体为游戏道具或物品，造型简洁醒目、关键外形特征鲜明。",
    },
    {
        "id": "scene",
        "label": "Scene",
        "label_zh": "游戏场景",
        "description": "Full environment or background scene",
        "description_zh": "完整地图或背景环境画面",
        "prompt": "画面为游戏场景或环境，构图层次分明、前景与背景色块区分清晰。",
    },
    {
        "id": "building",
        "label": "Building / Object",
        "label_zh": "建筑 / 物件",
        "description": "House, furniture, or environmental prop",
        "description_zh": "房屋、家具、路灯等场景摆件",
        "prompt": "主体为游戏建筑、家具或场景物件，结构规整、比例清晰、轮廓明确。",
    },
    {
        "id": "nature",
        "label": "Plant / Nature",
        "label_zh": "植物 / 自然",
        "description": "Tree, foliage, flower, or rock asset",
        "description_zh": "树木、花草、岩石等自然元素",
        "prompt": "主体为树木、植物或岩石等自然元素，轮廓分明、叶簇或石块用简洁大色块表现。",
    },
    {
        "id": "tile",
        "label": "Terrain Tile",
        "label_zh": "地形瓦片",
        "description": "Tileable ground, grass, or wall texture",
        "description_zh": "草地、砖墙、地板等地图瓦片素材",
        "prompt": "作为游戏地图地形或墙面瓦片素材，图案规整清晰、边界干净、便于拼接。",
    },
    {
        "id": "vfx",
        "label": "VFX",
        "label_zh": "特效",
        "description": "Fire, lightning, explosion, or magic effect",
        "description_zh": "火焰、闪电、爆炸、魔法光效",
        "prompt": "主体为游戏视觉特效，形状利落、明暗与色彩对比强烈，不使用柔和模糊渐变。",
    },
    {
        "id": "single_subject",
        "label": "Single Subject",
        "label_zh": "单个主体",
        "description": "One complete centered subject filling the frame",
        "description_zh": "画面居中只画一个完整主体",
        "prompt": "只画一个完整的主体，居中并尽量占满画面，四周只留少量空隙。",
    },
    {
        "id": "solid_bg",
        "label": "Solid BG",
        "label_zh": "纯色背景",
        "description": "Plain solid-color background for easy cutout",
        "description_zh": "与主体区分明显的单一纯色背景",
        "prompt": "背景是与主体颜色差别明显的单一纯色，不要地面、投影、文字、边框或水印。",
    },
    {
        "id": "top_down",
        "label": "Top-Down",
        "label_zh": "俯视视角",
        "description": "Top-down RPG perspective",
        "description_zh": "俯视 RPG 视角（Top-down）",
        "prompt": "采用俯视视角（Top-down），符合经典俯视 RPG 游戏画面透视。",
    },
    {
        "id": "side_view",
        "label": "Side View",
        "label_zh": "横版侧视",
        "description": "Flat side-scrolling perspective",
        "description_zh": "正侧面横版卷轴视角",
        "prompt": "采用正侧面视角，适合横版卷轴游戏画面。",
    },
    {
        "id": "isometric",
        "label": "Isometric 2.5D",
        "label_zh": "等距 2.5D",
        "description": "2.5D isometric perspective",
        "description_zh": "2.5D 等距斜视角（Isometric）",
        "prompt": "采用 2.5D 等距视角（Isometric），结构立体规整。",
    },
    {
        "id": "dark_outline",
        "label": "Bold Outline",
        "label_zh": "深色粗描边",
        "description": "Clean dark outlines around shapes",
        "description_zh": "清晰利落的深色外轮廓描边",
        "prompt": "主体和主要色块边缘带有清晰利落的深色粗描边。",
    },
]
PROMPT_TAG_MAP = {tag["id"]: tag for tag in PROMPT_TAGS}

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}

IMAGE_MIME_TO_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
}

IMAGE_EXT_TO_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
}

history_lock = threading.Lock()


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def png_size(data):
    """从 PNG 文件头读出图片尺寸，返回 "宽x高"。"""
    width, height = struct.unpack(">II", data[16:24])
    return f"{width}x{height}"


def to_data_uri(image_bytes, mime="image/png"):
    return f"data:{mime};base64," + base64.b64encode(image_bytes).decode("ascii")


def parse_data_uri(data_uri):
    """解析 data:image/...;base64,... 返回 (mime, 原始字节)。"""
    if not isinstance(data_uri, str) or ";base64," not in data_uri or not data_uri.startswith("data:"):
        raise ApiError(400, "Uploaded reference images are invalid.")
    header, encoded = data_uri.split(";base64,", 1)
    mime = header[len("data:"):].lower()
    if mime not in IMAGE_MIME_TO_EXT:
        raise ApiError(400, f"Unsupported reference image format: {mime}")
    try:
        return mime, base64.b64decode(encoded)
    except Exception:
        raise ApiError(400, "Uploaded reference image data is corrupted.")


def normalize_tags(raw_tags):
    """过滤并去重前端传入的提示词标签 ID，保持 PROMPT_TAGS 定义顺序。"""
    if not isinstance(raw_tags, list):
        return []
    selected = {tag_id for tag_id in raw_tags if isinstance(tag_id, str) and tag_id in PROMPT_TAG_MAP}
    return [tag["id"] for tag in PROMPT_TAGS if tag["id"] in selected]


# 提示词不要求模型画像素画，也不写像素网格和格数：实测模型遵守不了，像素化由后处理完成。
# 基础要求只保证"缩小成像素画后仍然看得清"的大色块与有限调色板；其余风格/主体/视角由用户勾选的标签决定。
def build_generate_prompt(subject, has_references, tag_ids=None):
    rules = [
        "纯色平涂的大色块，每个部位只用一两种颜色，色块之间边界清晰、明暗对比强。",
        "不要渐变、柔和阴影、高光过渡、纹理、噪点或细碎的小装饰。",
        "关键特征放大、加粗、简化，一眼就能认出是什么，不要细线条和细长的部件。",
        "使用有限的调色板，整张图的颜色不超过 16 种，相邻部位用差别明显的颜色。",
    ]
    for tag_id in normalize_tags(tag_ids or []):
        rules.append(PROMPT_TAG_MAP[tag_id]["prompt"])
    if has_references:
        rules.append("所提供的图片（图1、图2……）是参考图，具体怎么参考以上面的描述为准。")
    numbered = "\n".join(f"{idx}. {rule}" for idx, rule in enumerate(rules, start=1))
    return f"扁平卡通风格的游戏美术素材：{subject}。\n要求：\n{numbered}"


def build_edit_prompt(instruction, reference_count):
    prompt = (
        f"修改图1：{instruction}。\n"
        "除上述修改外，保持图1的主体、构图、配色和背景不变。\n"
        "保持图1的画风与比例：纯色平涂的大色块，边界清晰，"
        "不要渐变、柔和阴影、纹理或细线条，不要增加新的颜色。"
    )
    if reference_count > 1:
        prompt += f"\n图2 到图{reference_count} 是参考图，只按上面的修改要求使用，输出的仍然是修改后的图1。"
    return prompt


def pixelate(image, width, height):
    """把图片按目标尺寸分格，每格取出现最多的颜色，返回目标尺寸的图片。"""
    if Image is None:
        raise RuntimeError("缺少依赖 Pillow，无法在服务端执行像素化。")
    source = image.convert("RGB")
    # 先把相近的颜色归为一类再投票，避免细微色差分散票数。
    coarse = source.point(lambda value: value & 0xF8)
    source_width, source_height = source.size
    result = Image.new("RGB", (width, height))
    for cell_y in range(height):
        top = cell_y * source_height // height
        bottom = (cell_y + 1) * source_height // height
        for cell_x in range(width):
            left = cell_x * source_width // width
            right = (cell_x + 1) * source_width // width
            box = (left, top, right, bottom)
            area = (right - left) * (bottom - top)
            winner = max(coarse.crop(box).getcolors(area))[1]
            # 在胜出的那一类里取出现最多的原始颜色，不产生原图里没有的颜色。
            candidates = [
                (count, color)
                for count, color in source.crop(box).getcolors(area)
                if tuple(channel & 0xF8 for channel in color) == winner
            ]
            result.putpixel((cell_x, cell_y), max(candidates)[1])
    return result


def write_pixel_images(entry_dir):
    """为目录里的原图生成所有同比例的像素图，返回 {"宽x高": 访问路径}。"""
    if Image is None:
        raise RuntimeError("缺少依赖 Pillow，无法在服务端执行像素化。")
    pixels = {}
    with Image.open(entry_dir / ORIGINAL_NAME) as image:
        source_width, source_height = image.size
        for target in TARGET_SIZES:
            width, height = target["width"], target["height"]
            if width * source_height != height * source_width:
                continue
            name = f"{width}x{height}"
            pixelate(image, width, height).save(entry_dir / f"{name}.png")
            pixels[name] = f"/outputs/{entry_dir.parent.name}/{entry_dir.name}/{name}.png"
    return pixels


def summarize_session_title(subject):
    """用 DeepSeek 根据首次生成的主体描述提炼一个简短会话标题；未配置 key 或失败时返回空字符串。"""
    api_key = (os.environ.get("DEEPSEEK_API_KEY") or "").strip().strip("'\"")
    if not api_key or not subject:
        return ""
    payload = {
        "model": DEEPSEEK_MODEL,
        "messages": [
            {
                "role": "system",
                "content": (
                    "你是一个绘画会话命名助手。根据用户的绘画主体描述，提炼一个简短直观的标题。"
                    "中文控制在 4 到 10 个字，英文控制在 2 到 5 个词，跟随用户输入语言。"
                    "只输出标题本身，不要加引号、书名号、句号或任何解释。"
                ),
            },
            {"role": "user", "content": subject[:1000]},
        ],
        "max_tokens": 32,
        "temperature": 0.3,
        "stream": False,
    }
    request = urllib.request.Request(
        f"{DEEPSEEK_BASE_URL}/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=DEEPSEEK_TIMEOUT) as response:
            data = json.loads(response.read().decode("utf-8"))
        choices = data.get("choices") or []
        content = ((choices[0].get("message") or {}).get("content") or "") if choices else ""
        title = content.strip().splitlines()[0].strip() if content.strip() else ""
        title = title.strip(" \"'“”‘’《》【】。.!！?？")[:60]
        return title
    except Exception as error:
        print(f"DeepSeek 自动命名失败（已忽略）：{error}")
        return ""


def call_minimax(path, payload):
    api_key = (os.environ.get("MINIMAX_API_KEY") or "").strip().strip("'\"")
    if not api_key:
        raise ApiError(500, "MINIMAX_API_KEY is not set. Set it and restart the server.")

    request = urllib.request.Request(
        f"{BASE_URL}{path}",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=REQUEST_TIMEOUT) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", errors="replace")[:2000]
        raise ApiError(502, f"MiniMax returned HTTP {error.code}: {detail}")
    except (urllib.error.URLError, TimeoutError) as error:
        raise ApiError(502, f"Request to MiniMax failed: {error}")
    except json.JSONDecodeError:
        raise ApiError(502, "MiniMax returned invalid JSON.")


def resolve_model(body):
    model = (body.get("model") or IMAGE_MODEL).strip()
    if model not in IMAGE_MODELS:
        raise ApiError(400, f"Unsupported model: {model}")
    return model


def request_image(prompt, size, reference_uris, prompt_enhance=False, model=IMAGE_MODEL):
    """有参考图时走图片编辑接口，否则走文生图接口。返回 (PNG 字节, 该图的条目, 整个响应)。"""
    payload = {
        "model": model,
        "prompt": prompt,
        "size": size,
        "n": 1,
        "output_format": "png",
        "response_format": "b64_json",
    }
    if reference_uris:
        # 图片编辑接口的 Prompt 增强始终开启，无法关闭。
        payload["images"] = [{"image_url": uri} for uri in reference_uris]
        result = call_minimax("/images/edits", payload)
    else:
        payload["disable_prompt_enhanced"] = not prompt_enhance
        result = call_minimax("/images/generations", payload)

    items = result.get("data") or []
    if not items:
        raise ApiError(502, f"MiniMax returned no image: {json.dumps(result, ensure_ascii=False)[:2000]}")
    item = items[0]
    if "error" in item:
        error = item["error"]
        raise ApiError(502, f"Image generation failed ({error.get('code')}): {error.get('message')}")
    if item.get("b64_json"):
        return base64.b64decode(item["b64_json"]), item, result
    if item.get("url"):
        with urllib.request.urlopen(item["url"], timeout=REQUEST_TIMEOUT) as response:
            return response.read(), item, result
    raise ApiError(502, "MiniMax response contains neither b64_json nor url.")


def read_uploads(body):
    """取出页面上传的参考图列表，统一返回 [{"name": 文件名, "data_url": data URI}]。"""
    uploads = body.get("uploads") or []
    if not isinstance(uploads, list):
        raise ApiError(400, "Uploaded reference images are invalid.")
    parsed = []
    for index, item in enumerate(uploads, start=1):
        if isinstance(item, str):
            name = f"upload-{index}"
            data_url = item
        elif isinstance(item, dict):
            name = (item.get("name") or "").strip() or f"upload-{index}"
            data_url = item.get("data_url")
        else:
            raise ApiError(400, "Uploaded reference images are invalid.")
        if not isinstance(data_url, str) or not data_url.startswith("data:image/"):
            raise ApiError(400, "Uploaded reference images are invalid.")
        parsed.append({"name": name, "data_url": data_url})
    return parsed


def save_input_images(session_dir, uploads):
    """把 generate 时上传的参考图保存到 <请求目录>/inputs/，供编辑页展示和后续编辑复用。"""
    if not uploads:
        return []
    inputs_dir = session_dir / INPUTS_DIR_NAME
    inputs_dir.mkdir(parents=True, exist_ok=True)
    saved = []
    for index, upload in enumerate(uploads, start=1):
        mime, raw_bytes = parse_data_uri(upload["data_url"])
        ext = IMAGE_MIME_TO_EXT[mime]
        input_id = f"input-{index:02d}"
        filename = f"{input_id}{ext}"
        (inputs_dir / filename).write_bytes(raw_bytes)
        saved.append(
            {
                "id": input_id,
                "name": upload["name"],
                "file": filename,
                "url": f"/outputs/{session_dir.name}/{INPUTS_DIR_NAME}/{filename}",
            }
        )
    return saved


def read_session_input(session_dir, input_item):
    """读取已保存的初始参考图，返回 data URI。"""
    path = (session_dir / INPUTS_DIR_NAME / input_item["file"]).resolve()
    if path.parent != (session_dir / INPUTS_DIR_NAME).resolve() or not path.is_file():
        raise ApiError(400, f"Initial reference image not found: {input_item.get('id')}")
    mime = IMAGE_EXT_TO_MIME.get(path.suffix.lower(), "image/png")
    return to_data_uri(path.read_bytes(), mime)


# 一次"请求"（session）是 outputs/ 下的一个一级目录，里面是这次请求的所有版本和 history.json。
# 名字以时间开头，按名字排序最靠后的就是当前的请求。


def session_dirs():
    if not OUTPUT_DIR.is_dir():
        return []
    return sorted(path for path in OUTPUT_DIR.iterdir() if path.is_dir())


def create_session():
    """新建一个请求目录，并保证它的名字排在所有已有目录之后。调用方需持有 history_lock。"""
    existing = session_dirs()
    while True:
        name = f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:4]}"
        if not existing or name > existing[-1].name:
            break
        time.sleep(0.2)
    session_dir = OUTPUT_DIR / name
    session_dir.mkdir(parents=True)
    return session_dir


def current_session():
    """返回当前请求的目录，没有就新建一个。"""
    with history_lock:
        existing = session_dirs()
        return existing[-1] if existing else create_session()


def resolve_session_dir(session_name=None):
    """按名称找到指定请求目录；未指定时优先用 state.json 中的目录，否则取最新目录。"""
    with history_lock:
        existing = session_dirs()
        if not existing:
            raise ApiError(404, "No session found.")
        target_name = (session_name or "").strip() or load_ui_state().get("session")
        if target_name:
            for path in existing:
                if path.name == target_name:
                    return path
            if session_name:
                raise ApiError(404, f"Session not found: {target_name}")
        return existing[-1]


def load_session_meta(session_dir):
    """读取会话的自定义名称与置顶状态。调用方需持有 history_lock。"""
    meta_file = session_dir / META_NAME
    if not meta_file.is_file():
        return {}
    try:
        data = json.loads(meta_file.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def write_session_meta(session_dir, meta):
    """写入会话元数据到 <请求>/meta.json。调用方需持有 history_lock。"""
    (session_dir / META_NAME).write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def format_id_timestamp(identifier, fallback_path=None):
    """从 YYYYMMDD-HHMMSS-... 形式的编号解析时间，返回 YYYY-MM-DD HH:MM。"""
    if isinstance(identifier, str) and len(identifier) >= 15 and identifier[8] == "-":
        date_part, time_part = identifier[:8], identifier[9:15]
        if date_part.isdigit() and time_part.isdigit():
            return (
                f"{date_part[0:4]}-{date_part[4:6]}-{date_part[6:8]} "
                f"{time_part[0:2]}:{time_part[2:4]}"
            )
    if fallback_path and fallback_path.exists():
        return time.strftime("%Y-%m-%d %H:%M", time.localtime(fallback_path.stat().st_mtime))
    return ""


def list_sessions():
    """返回所有非空历史请求的摘要列表（置顶优先，其余按时间倒序）。"""
    summaries = []
    with history_lock:
        dirs = list(reversed(session_dirs()))
        for session_dir in dirs:
            history = load_history(session_dir)
            if not history:
                continue
            meta = load_session_meta(session_dir)
            root = next((item for item in history if item.get("kind") == "generate"), history[0])
            latest = history[-1]
            custom_title = (meta.get("title") or "").strip()
            history_file = session_dir / HISTORY_NAME
            created_at = format_id_timestamp(history[0].get("id") or session_dir.name, session_dir)
            updated_at = format_id_timestamp(latest.get("id") or session_dir.name, history_file)
            summaries.append(
                {
                    "session": session_dir.name,
                    "title": custom_title or root.get("user_text") or session_dir.name,
                    "custom_title": custom_title,
                    "pinned": bool(meta.get("pinned")),
                    "pinned_at": meta.get("pinned_at") or 0,
                    "count": len(history),
                    "created_at": created_at,
                    "updated_at": updated_at,
                    "thumbnail": latest.get("image"),
                    "model": root.get("model"),
                    "shape_id": root.get("shape_id"),
                    "size": root.get("output_size") or root.get("actual_size"),
                    "tags": root.get("tags") or [],
                }
            )
    summaries.sort(key=lambda item: (not item["pinned"], -(item["pinned_at"] if item["pinned"] else 0)))
    return summaries


def load_history(session_dir):
    history_file = session_dir / HISTORY_NAME
    if not history_file.is_file():
        return []
    return json.loads(history_file.read_text(encoding="utf-8"))


def write_history(session_dir, history):
    (session_dir / HISTORY_NAME).write_text(
        json.dumps(history, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def load_ui_state():
    """读取保存的界面/绘画状态，不存在或损坏时返回空字典。调用方需持有 history_lock。"""
    state_file = OUTPUT_DIR / STATE_NAME
    if not state_file.is_file():
        return {}
    try:
        data = json.loads(state_file.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def write_ui_state(data):
    """把当前界面/绘画状态写入 outputs/state.json。调用方需持有 history_lock。"""
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    (OUTPUT_DIR / STATE_NAME).write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
    )


def update_ui_state(**updates):
    """合并更新 outputs/state.json 中的部分字段。"""
    with history_lock:
        current = load_ui_state()
        current.update(updates)
        write_ui_state(current)
        return current


def save_entry_ref_images(entry_dir, uploads):
    """把 edit 时额外上传的参考图保存到 <请求目录>/<id>/refs/，便于历史版本随时追溯预览。"""
    if not uploads:
        return []
    refs_dir = entry_dir / REFS_DIR_NAME
    refs_dir.mkdir(parents=True, exist_ok=True)
    saved = []
    for index, upload in enumerate(uploads, start=1):
        mime, raw_bytes = parse_data_uri(upload["data_url"])
        ext = IMAGE_MIME_TO_EXT[mime]
        ref_id = f"ref-{index:02d}"
        filename = f"{ref_id}{ext}"
        (refs_dir / filename).write_bytes(raw_bytes)
        saved.append(
            {
                "id": ref_id,
                "name": upload["name"],
                "file": filename,
                "url": f"/outputs/{entry_dir.parent.name}/{entry_dir.name}/{REFS_DIR_NAME}/{filename}",
            }
        )
    return saved


def save_entry(session_dir, image_bytes, fields, extra_uploads=None):
    """把原图存进 <请求目录>/<id>/，并追加一条历史记录，返回这条记录（像素图仅在网页端即时计算，不落盘）。"""
    entry_id = f"{time.strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    entry_dir = session_dir / entry_id
    entry_dir.mkdir(parents=True)
    (entry_dir / ORIGINAL_NAME).write_bytes(image_bytes)
    extra_fields = dict(fields)
    if extra_uploads is not None:
        extra_fields["upload_images"] = save_entry_ref_images(entry_dir, extra_uploads)
    entry = {
        "id": entry_id,
        "image": f"/outputs/{session_dir.name}/{entry_id}/{ORIGINAL_NAME}",
        "pixels": {},
        "actual_size": png_size(image_bytes),
        **extra_fields,
    }
    with history_lock:
        history = load_history(session_dir)
        history.append(entry)
        write_history(session_dir, history)
    return entry


def migrate_outputs():
    """把旧版布局（outputs/history.json 和 outputs/<id>/）整体搬进一个请求目录。"""
    old_history_file = OUTPUT_DIR / HISTORY_NAME
    if not old_history_file.is_file():
        return
    with history_lock:
        history = json.loads(old_history_file.read_text(encoding="utf-8"))
        old_entry_dirs = [path for path in OUTPUT_DIR.iterdir() if path.is_dir()]
        session_dir = create_session()
        for entry_dir in old_entry_dirs:
            entry_dir.rename(session_dir / entry_dir.name)
        prefix = f"/outputs/{session_dir.name}/"
        for entry in history:
            entry["image"] = entry["image"].replace("/outputs/", prefix, 1)
            entry["pixels"] = {
                name: url.replace("/outputs/", prefix, 1)
                for name, url in entry.get("pixels", {}).items()
            }
        write_history(session_dir, history)
        old_history_file.unlink()


def find_entry(session_dir, entry_id):
    with history_lock:
        history = load_history(session_dir)
    for entry in history:
        if entry["id"] == entry_id:
            return entry
    return None


def read_original(session_dir, entry):
    return (session_dir / entry["id"] / ORIGINAL_NAME).read_bytes()


def find_session_inputs(session_dir):
    """返回当前请求保存的初始输入图列表。"""
    with history_lock:
        history = load_history(session_dir)
    for entry in history:
        if entry.get("input_images"):
            return entry["input_images"]
    return []


def handle_generate(body):
    subject = (body.get("subject") or "").strip()
    shape_id = body.get("shape_id")
    shape = SHAPE_OPTIONS.get(shape_id)
    model = resolve_model(body)
    uploads = read_uploads(body)
    tags = normalize_tags(body.get("tags"))
    if shape is None:
        raise ApiError(400, f"Unsupported aspect ratio: {shape_id}")
    if not subject:
        raise ApiError(400, "Please describe what to draw.")
    if len(uploads) > MAX_REFERENCE_IMAGES:
        raise ApiError(400, f"At most {MAX_REFERENCE_IMAGES} reference images are allowed.")

    upload_uris = [item["data_url"] for item in uploads]
    prompt = build_generate_prompt(subject, bool(upload_uris), tags)
    image_bytes, item, result = request_image(
        prompt, shape["output_size"], upload_uris, bool(body.get("prompt_enhance")), model=model
    )

    # 若当前请求目录已有历史记录，则自动新建一个请求目录，避免混入旧请求。
    with history_lock:
        existing = session_dirs()
        if existing and not load_history(existing[-1]):
            session_dir = existing[-1]
        else:
            session_dir = create_session()
        meta = load_session_meta(session_dir)
    input_images = save_input_images(session_dir, uploads)
    entry = save_entry(
        session_dir,
        image_bytes,
        {
            "kind": "generate",
            "parent": None,
            "model": model,
            "shape_id": shape_id,
            "shape_label": shape["label"],
            "output_size": shape["output_size"],
            "tags": tags,
            "input_images": input_images,
            "reference_ids": [],
            "input_ids": [],
            "upload_count": len(uploads),
            "user_text": subject,
            "prompt": prompt,
            "revised_prompt": item.get("revised_prompt"),
            "usage": result.get("usage"),
        },
    )
    update_ui_state(
        page="editor",
        session=session_dir.name,
        current_id=entry["id"],
        view="original",
        reference_ids=[],
        input_ids=[],
        instruction="",
        subject="",
    )
    return {"session": session_dir.name, "entry": entry, "meta": meta}


def handle_edit(body):
    session_dir = resolve_session_dir(body.get("session"))
    instruction = (body.get("instruction") or "").strip()
    parent = find_entry(session_dir, body.get("parent_id"))
    model = resolve_model(body)
    uploads = read_uploads(body)
    if parent is None:
        raise ApiError(400, "The image to edit was not found.")
    if not instruction:
        raise ApiError(400, "Please describe the change.")

    # 图1 是被修改的图，之后依次是勾选的其他版本、勾选的初始输入图和本次上传的图片。
    parent_bytes = read_original(session_dir, parent)
    reference_uris = [to_data_uri(parent_bytes)]
    reference_ids = []
    for reference_id in body.get("reference_ids") or []:
        if reference_id == parent["id"] or reference_id in reference_ids:
            continue
        reference = find_entry(session_dir, reference_id)
        if reference is None:
            raise ApiError(400, f"Reference image not found: {reference_id}")
        reference_ids.append(reference_id)
        reference_uris.append(to_data_uri(read_original(session_dir, reference)))

    session_inputs = {item["id"]: item for item in find_session_inputs(session_dir)}
    input_ids = []
    for input_id in body.get("input_ids") or []:
        if input_id in input_ids:
            continue
        input_item = session_inputs.get(input_id)
        if input_item is None:
            raise ApiError(400, f"Initial reference image not found: {input_id}")
        input_ids.append(input_id)
        reference_uris.append(read_session_input(session_dir, input_item))

    reference_uris += [item["data_url"] for item in uploads]
    if len(reference_uris) > MAX_REFERENCE_IMAGES:
        raise ApiError(400, f"At most {MAX_REFERENCE_IMAGES} images are allowed per request.")

    prompt = build_edit_prompt(instruction, len(reference_uris))
    # 修改结果与被修改的原图保持同样的尺寸。
    image_bytes, item, result = request_image(
        prompt, png_size(parent_bytes), reference_uris, model=model
    )
    entry = save_entry(
        session_dir,
        image_bytes,
        {
            "kind": "edit",
            "parent": parent["id"],
            "model": model,
            "reference_ids": reference_ids,
            "input_ids": input_ids,
            "upload_count": len(uploads),
            "user_text": instruction,
            "prompt": prompt,
            "revised_prompt": item.get("revised_prompt"),
            "usage": result.get("usage"),
        },
        extra_uploads=uploads,
    )
    update_ui_state(
        page="editor",
        session=session_dir.name,
        current_id=entry["id"],
        reference_ids=[],
        input_ids=[],
        instruction="",
    )
    return entry


def handle_summarize_title(body):
    """独立接口：用 DeepSeek 对首次生图的主体描述提炼简短标题，供前端异步实时刷新。"""
    subject = (body.get("subject") or "").strip()
    if not subject:
        return {"title": ""}
    return {"title": summarize_session_title(subject)}


def handle_rename_session(body):
    """重命名指定会话（空标题表示清除自定义名称，恢复默认）。"""
    session_name = (body.get("session") or "").strip()
    if not session_name:
        raise ApiError(400, "Missing session.")
    title = (body.get("title") or "").strip()[:120]
    session_dir = resolve_session_dir(session_name)
    with history_lock:
        meta = load_session_meta(session_dir)
        if title:
            meta["title"] = title
        else:
            meta.pop("title", None)
        write_session_meta(session_dir, meta)
    return {"session": session_dir.name, "title": title, "meta": meta}


def handle_pin_session(body):
    """置顶或取消置顶指定会话。"""
    session_name = (body.get("session") or "").strip()
    if not session_name:
        raise ApiError(400, "Missing session.")
    pinned = bool(body.get("pinned"))
    session_dir = resolve_session_dir(session_name)
    with history_lock:
        meta = load_session_meta(session_dir)
        meta["pinned"] = pinned
        if pinned:
            meta["pinned_at"] = time.time()
        else:
            meta.pop("pinned_at", None)
        write_session_meta(session_dir, meta)
    return {"session": session_dir.name, "pinned": pinned, "meta": meta}


def handle_delete_session(body):
    """删除整个指定会话目录；若当前 state.json 指向该会话则重置回首页状态。"""
    session_name = (body.get("session") or "").strip()
    if not session_name:
        raise ApiError(400, "Missing session.")
    session_dir = resolve_session_dir(session_name)
    output_root = OUTPUT_DIR.resolve()
    target_dir = session_dir.resolve()
    if target_dir.parent != output_root:
        raise ApiError(400, "Invalid session path.")
    with history_lock:
        if target_dir.exists():
            shutil.rmtree(target_dir)
        ui_state = load_ui_state()
        if ui_state.get("session") == session_name:
            ui_state.update(
                page="home",
                session=None,
                current_id=None,
                view="original",
                reference_ids=[],
                input_ids=[],
                instruction="",
            )
            write_ui_state(ui_state)
    return {"deleted": True, "session": session_name}


def handle_save_state(body):
    """保存前端同步过来的当前绘画与界面状态到 outputs/state.json。"""
    if not isinstance(body, dict):
        raise ApiError(400, "State payload must be a JSON object.")
    allowed = {
        "page",
        "session",
        "current_id",
        "view",
        "reference_ids",
        "input_ids",
        "instruction",
        "subject",
        "shape_id",
        "model",
        "tags",
    }
    filtered = {key: value for key, value in body.items() if key in allowed}
    return update_ui_state(**filtered)


def handle_new_session(body):
    """开始一次新的请求：若当前目录为空则直接复用，否则新建一个请求目录。"""
    with history_lock:
        existing = session_dirs()
        if existing and not load_history(existing[-1]):
            session_dir = existing[-1]
        else:
            session_dir = create_session()
    return {"session": session_dir.name, "entries": []}


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        if path == "/api/config":
            self.send_json(
                200,
                {
                    "shapes": [
                        {"id": shape_id, **shape}
                        for shape_id, shape in SHAPE_OPTIONS.items()
                    ],
                    "target_sizes": TARGET_SIZES,
                    "prompt_tags": [
                        {
                            "id": tag["id"],
                            "label": tag["label"],
                            "label_zh": tag["label_zh"],
                            "description": tag["description"],
                            "description_zh": tag["description_zh"],
                        }
                        for tag in PROMPT_TAGS
                    ],
                    "max_reference_images": MAX_REFERENCE_IMAGES,
                    "model": IMAGE_MODEL,
                    "models": MODEL_OPTIONS,
                    "has_api_key": bool(os.environ.get("MINIMAX_API_KEY")),
                },
            )
        elif path == "/api/sessions":
            self.send_json(200, {"sessions": list_sessions()})
        elif path == "/api/history":
            requested_session = (query.get("session") or [None])[0]
            with history_lock:
                ui_state = load_ui_state()
                existing = session_dirs()
                target_name = requested_session or ui_state.get("session")
                target = next((d for d in existing if d.name == target_name), None)
                if requested_session and target is None:
                    self.send_json(404, {"error": f"Session not found: {requested_session}"})
                    return
                if target is None and existing:
                    target = existing[-1]
                if target is not None:
                    session_name = target.name
                    history = load_history(target)
                    meta = load_session_meta(target)
                else:
                    session_name = None
                    history = []
                    meta = {}
            self.send_json(
                200,
                {
                    "session": session_name,
                    "entries": history,
                    "meta": meta,
                    "ui_state": ui_state,
                },
            )
        elif path.startswith("/outputs/"):
            self.send_file(
                OUTPUT_DIR,
                path[len("/outputs/"):],
                allowed={".png", ".jpg", ".jpeg", ".webp"},
            )
        else:
            relative = "index.html" if path == "/" else path.lstrip("/")
            self.send_file(WEB_DIR, relative, allowed={".html", ".js", ".css"})

    def do_POST(self):
        handlers = {
            "/api/generate": handle_generate,
            "/api/edit": handle_edit,
            "/api/summarize_title": handle_summarize_title,
            "/api/session": handle_new_session,
            "/api/session/rename": handle_rename_session,
            "/api/session/pin": handle_pin_session,
            "/api/session/delete": handle_delete_session,
            "/api/state": handle_save_state,
        }
        handler = handlers.get(self.path.split("?", 1)[0])
        if handler is None:
            self.send_json(404, {"error": "Unknown endpoint."})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length > MAX_BODY_BYTES:
                raise ApiError(413, "Request body is too large.")
            body = json.loads(self.rfile.read(length).decode("utf-8") or "{}")
            self.send_json(200, handler(body))
        except ApiError as error:
            self.send_json(error.status, {"error": error.message})
        except json.JSONDecodeError:
            self.send_json(400, {"error": "Request body is not valid JSON."})
        except Exception as error:  # 兜底，避免把连接直接挂掉
            self.send_json(500, {"error": f"Internal server error: {error}"})

    def send_json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, base_dir, relative, allowed):
        target = (base_dir / relative).resolve()
        inside = base_dir.resolve() in target.parents
        if not inside or target.suffix not in allowed or not target.is_file():
            self.send_json(404, {"error": "File not found."})
            return
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", CONTENT_TYPES[target.suffix])
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    migrate_outputs()
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    if not os.environ.get("MINIMAX_API_KEY"):
        print("警告：没有读到环境变量 MINIMAX_API_KEY，生成和修改会失败。")
    print(f"打开 http://127.0.0.1:{port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
