"""Perplexity LLM client (Sonar chat models + Agent API for anthropic/openai)."""
import json, re, time, urllib.request, urllib.error
from .config import *


def _clamp_temp(v, default=None):
    """Parse a temperature into the valid [0, 2] range, or `default` if missing/bad."""
    try:
        return max(0.0, min(2.0, float(v)))
    except (TypeError, ValueError):
        return default


def _perplexity_complete(model, sys_msg, usr_msg, api_key, max_out=16000, temperature=None):
    """Single completion call. Third-party models (anthropic/*, openai/*, google/*,
    xai/*) use the Agent API; native Sonar models use the Chat API. `temperature`
    defaults to 0.1 (low, for consistent judging) when not supplied. Some models reject
    an explicit temperature (e.g. Claude with thinking) — those are retried without it
    and remembered in _NO_TEMP_MODELS. Returns the raw text."""
    temp = 0.1 if temperature is None else max(0.0, min(2.0, float(temperature)))
    # Anthropic caps temperature at 1.0; OpenAI / Google / xAI / Sonar allow up to 2.0.
    if model.startswith("anthropic/"):
        temp = min(temp, 1.0)
    use_agent = "/" in model

    def _payload(send_temp):
        if use_agent:
            p = {"model": model, "input": usr_msg, "max_output_tokens": max_out}
            if sys_msg: p["instructions"] = sys_msg
            if send_temp: p["temperature"] = temp
            return json.dumps(p).encode(), PERPLEXITY_AGENT_URL
        msgs = ([{"role": "system", "content": sys_msg}] if sys_msg else []) + \
               [{"role": "user", "content": usr_msg}]
        p = {"model": model, "messages": msgs, "max_tokens": max_out}
        if send_temp: p["temperature"] = temp
        return json.dumps(p).encode(), PERPLEXITY_CHAT_URL

    def _post(send_temp):
        data, url = _payload(send_temp)
        req = urllib.request.Request(url, data=data,
            headers={"Authorization": f"Bearer {api_key}", "Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=600) as resp:
            return json.loads(resp.read())

    send_temp = model not in _NO_TEMP_MODELS
    try:
        rd = _post(send_temp)
    except urllib.error.HTTPError as e:
        # Some models reject an explicit temperature outright — drop it and retry once.
        if e.code == 400 and send_temp:
            _NO_TEMP_MODELS.add(model)
            rd = _post(False)
        else:
            raise
    if use_agent:
        try: return rd["output"][0]["content"][0]["text"]
        except (KeyError, IndexError): return ""
    return rd.get("choices", [{}])[0].get("message", {}).get("content", "")

__all__ = ['_clamp_temp', '_perplexity_complete']
