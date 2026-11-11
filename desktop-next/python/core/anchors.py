"""阅读记录校验规则（旧 ``DesktopController.rememberPosition`` 语义）。

只做存储前的清洗与范围校验；旧 anchor 只保存、不换算，本阶段也不把它当作
PDF.js 坐标使用（协议 §4.3）。
"""

from __future__ import annotations

import math

from core import BadRequest

#: 合法阅读侧。
SIDES = ("left", "right")
#: 旧缩放模式。
ZOOM_MODES = ("custom", "width", "page")
#: 旧坐标绝对值上限（controller.py ``abs(x) > 100000``）。
MAX_COORD = 100000.0
#: 锚点 viewX / viewY 必须落在 [0, 1]。
MIN_VIEW, MAX_VIEW = 0.0, 1.0


def _as_number(value, field):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise BadRequest("%s 必须是数字。" % field)
    number = float(value)
    if not math.isfinite(number):
        raise BadRequest("%s 必须是有限数字。" % field)
    return number


def _as_int(value, field):
    """旧实现使用 ``int(value)``；这里接受 int 与整值 float，拒绝 bool。"""

    if isinstance(value, bool):
        raise BadRequest("%s 必须是整数。" % field)
    if isinstance(value, int):
        return value
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    raise BadRequest("%s 必须是整数。" % field)


def clean_anchor(value):
    """校验并规范化旧 anchor 字典。

    合法输入 ``{page:int>=0, x, y, viewX, viewY}``；``x``/``y`` 有限且
    ``abs <= 100000``，``viewX``/``viewY`` 在 ``[0, 1]``。非法抛
    :class:`core.BadRequest`（host 映射 ``BAD_REQUEST``）。
    """

    if value is None:
        return None
    if not isinstance(value, dict):
        raise BadRequest("anchor 必须是对象。")
    page = _as_int(value.get("page"), "anchor.page")
    x = _as_number(value.get("x"), "anchor.x")
    y = _as_number(value.get("y"), "anchor.y")
    view_x = _as_number(value.get("viewX"), "anchor.viewX")
    view_y = _as_number(value.get("viewY"), "anchor.viewY")
    if page < 0:
        raise BadRequest("anchor.page 不能为负数。")
    if abs(x) > MAX_COORD or abs(y) > MAX_COORD:
        raise BadRequest("anchor.x / anchor.y 超出范围。")
    if not MIN_VIEW <= view_x <= MAX_VIEW or not MIN_VIEW <= view_y <= MAX_VIEW:
        raise BadRequest("anchor.viewX / anchor.viewY 必须在 0–1 之间。")
    # 键顺序与旧 cleaned 字典一致（x, y, viewX, viewY, page）。
    return {"x": x, "y": y, "viewX": view_x, "viewY": view_y, "page": page}


def clean_reading(side, page, scale, zoom_mode, anchor=None):
    """校验 ``reading.save`` 的参数，返回 ``(side, state)``。

    ``state`` = ``{page, scale, zoomMode}``，仅在提供了合法 anchor 时附带
    ``anchor`` 键（旧 ``rememberPosition`` 在无 anchor 时会丢弃旧 anchor）。
    """

    if side not in SIDES:
        raise BadRequest("side 必须是 left 或 right。")
    page_value = _as_int(page, "page")
    if page_value < 0:
        raise BadRequest("page 不能为负数。")
    scale_value = _as_number(scale, "scale")
    if scale_value <= 0:
        raise BadRequest("scale 必须大于 0。")
    if zoom_mode not in ZOOM_MODES:
        raise BadRequest("zoomMode 必须是 custom / width / page。")
    cleaned_anchor = clean_anchor(anchor)
    state = {"page": page_value, "scale": scale_value, "zoomMode": zoom_mode}
    if cleaned_anchor is not None:
        state["anchor"] = cleaned_anchor
    return side, state
