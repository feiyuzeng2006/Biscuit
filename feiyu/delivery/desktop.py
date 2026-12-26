"""Ticket-scoped desktop requests serialized with edits on the server's main lane."""

import json
import threading
from pathlib import Path

from .. import activity, taskstate
from .common import Cancelled, ReviewError, check
from .service import Delivery


class Bridge:
    def __init__(self):
        self.pending = {}
        self.lock = threading.Lock()
        self.service = None

    def enqueue(self, server, message, line):
        ticket = message.get('ticket')
        if not isinstance(ticket, str) or not 1 <= len(ticket) <= 80:
            return
        with self.lock:
            if message.get('op') == 'delivery_cancel':
                if ticket in self.pending:
                    self.pending[ticket].set()
                return
            if server.busy or len(self.pending) >= 8 or ticket in self.pending:
                error = '请等待当前任务结束。'
            elif len(line) > 1024 * 1024:
                error = '请求过长，请精简要求或样例。'
            else:
                self.pending[ticket] = threading.Event()
                server.inbox.put(('delivery', line))
                return
        server.proto.send('delivery', ticket=ticket, error=error)

    def handle(self, server, line):
        request = json.loads(line)
        ticket = request['ticket']
        with self.lock:
            cancel = self.pending.get(ticket)
        if not cancel:
            return

        def interrupt():
            if cancel.is_set() or server.stopped:
                raise Cancelled

        def progress(data):
            server.proto.send('delivery', ticket=ticket, progress=data)

        try:
            interrupt()
            check(server.trusted and not server.busy, '请在本地桌面空闲时使用交付验收。')
            check(not server.needs_project, '请先打开一个 Git 项目。')
            agent = server.agent
            root = Path(server.workspace).resolve()
            check(root == Path(agent.toolbox.root).resolve(), '工作区已改变，请重新打开验收。')
            if request.get('action') in ('prepare', 'run', 'manual', 'confirm', 'activate'):
                check(agent.mode not in ('readonly', 'plan'), '请退出只读或规划模式再确认或运行。')
                check(
                    not agent._verification_busy() and not (activity.snapshot(agent) or {}).get('pending'),
                    '还有后台命令或未核对的操作。请先在任务记录中处理。',
                )
            if self.service is None or self.service.root != root:
                self.service = Delivery(root)
            task = getattr(agent, 'task_state', None)
            requests = (
                getattr(task, 'requests', [])
                if task and (task.session_id, task.task_id) == (agent.session_id, agent.task_id)
                else []
            )
            if request.get('action') == 'requirement':
                check(requests and requests[-1].get('source') == 'user', '当前任务没有可带入的要求。')
                text = requests[-1]['text']
                check(len(text) <= 6000, '最近的要求超过 6000 字，请选取需要验收的部分粘贴。')
                data = {'text': text}
            else:
                data = self.service.dispatch(request, interrupt, progress)
            if request['action'] == 'setup':
                data['hasRequest'] = bool(requests)
            server.proto.send('delivery', ticket=ticket, action=request['action'], data=data)
        except ReviewError as exc:
            server.proto.send('delivery', ticket=ticket, error=str(exc))
        except taskstate.PersistenceError:
            server.proto.send('delivery', ticket=ticket, error='无法安全保存或读取本地证据，请检查私有目录。')
        except (OSError, ValueError, TypeError, KeyError, RecursionError, OverflowError):
            server.proto.send('delivery', ticket=ticket, error='无法核对本地文件或参数，请刷新后重试。')
        except Exception:  # noqa: BLE001
            # Do not leak paths, sample values or test source via generic chat errors.
            server.proto.send('delivery', ticket=ticket, error='验收未完成，未采用不完整的结论。')
        finally:
            with self.lock:
                self.pending.pop(ticket, None)
