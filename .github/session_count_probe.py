import asyncio
import sys
import threading
from types import SimpleNamespace

from agent.subagents.background import active_count, dispatch_async_delegation, get_durable_delegation
from gateway.config import GatewayConfig, Platform
from gateway.session import SessionSource, SessionStore
from gateway.session_authority import LiveSession, initialize_session_authority
from gateway.session_controls import AuthorityConnection
from gateway.session_usage import idle_usage_publisher, publish_usage, snapshot_usage
from gateway.session_contract import SessionRef
from hermes_cli.gateway_connection import SessionState
from hermes_cli.gateway_tools import GatewayProcessView
from hermes_constants import get_hermes_home
from tests.fixtures.storage_seed import seed_session
from tests.gateway.test_local_viewer_usage import _agent, _turn

async def main():
    store = SessionStore(get_hermes_home() / 'sessions', GatewayConfig())
    agents, views, states = {}, {}, {}
    runner = SimpleNamespace(_session_db=store.persistence, session_store=store, _draining=False,
                             _cached_agent_for=agents.get, _adapter_for_source=lambda source: None)
    authority = await initialize_session_authority(runner, profile_id='main', instance_id='owner')
    conn = AuthorityConnection(authority, object(), {'user_id': 'owner'})
    gate = threading.Event()
    def worker():
        assert gate.wait(30)
        return {'summary': 'done', 'status': 'completed', 'api_calls': 0}
    try:
        for sid in ('A', 'B'):
            route = f'agent:main:local:dm:{sid}'
            seed_session(authority.persistence, sid, 'cli', chat_id=sid, user_id=conn.actor.subject)
            source = SessionSource(platform=Platform.LOCAL, chat_id=sid, user_id=conn.actor.subject, chat_type='dm')
            authority.sessions[sid] = LiveSession(source, route)
            states[sid] = SessionState(sid)
            agent = agents[route] = _agent()
            agent.session_id = sid
            agent.connection = SimpleNamespace(state=states.get)
            views[sid] = GatewayProcessView(agent)
        jobs = [dispatch_async_delegation(goal='count probe', context=None, toolsets=None, role='leaf',
                 model=None, session_key=authority.sessions['A'].route, parent_session_id='A', runner=worker)
                for _ in range(2)]
        assert all(j['status'] == 'dispatched' for j in jobs), jobs
        assert all(get_durable_delegation(j['delegation_id']) for j in jobs)
        print('live units:', active_count(), 'durable records:', len(jobs))
        for sid in ('A', 'B'):
            live = authority.sessions[sid]
            ref = SessionRef('main', sid)
            agent = agents[live.route]
            frames, idle = [], []
            turn = _turn(Platform.LOCAL, frames, agent)
            turn._ctx.session_key = live.route
            turn._approval_owner = (authority, sid, 1)
            publish_usage(turn, agent)
            states[sid].apply_event(*frames[-1])
            live.event_stream.observers.add(idle.append)
            idle_usage_publisher(turn._approval_owner, agent)()
            reply = await conn.dispatch({'id': 1, 'method': 'session.stats', 'params': {'session_id': sid}})
            assert 'result' in reply, reply
            counts = dict(turn=frames[-1][1]['active_subagents'], idle=idle[-1]['params']['payload']['active_subagents'],
                          stats=reply['result']['active_subagents'], snapshot=snapshot_usage(authority,ref,agent)['active_subagents'],
                          cli=views[sid].active_delegations())
            print(sid, counts)
            expected = 2 if sid == 'A' else int(sys.argv[1])
            assert set(counts.values()) == {expected}, counts
    finally:
        gate.set()
        await conn.close()
        for _ in range(500):
            if not active_count():
                break
            await asyncio.sleep(.01)
        assert active_count() == 0
        print('live units after release:', active_count())

asyncio.run(main())
