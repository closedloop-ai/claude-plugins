"""Every BLOCKS link between two tickets the graph draws is drawn, wherever those tickets sit.

PRD-7 has one ticket, A (ISS-10). A blocks X, Y and Z (ISS-11, ISS-12, ISS-13), which are outside
the scope, and Y blocks Z. B1 and B2 (ISS-20, ISS-21) block A from outside; B1 also blocks B2 and Y.
W (ISS-14) also blocks Z, so W is drawn as Z's other blocker whenever outside blockers are on. V (ISS-15)
waits on Z, two layers down, and is never drawn.
The root tests add links on PRD-7 itself: it blocks R (ISS-30), Q (ISS-31) blocks it, and P (ISS-32)
blocks Q.
"""

import re

import pytest
from conftest import embedded, new_graph, refresh_body

SCOPE_EDGES = {("ISS-10", "ISS-11"), ("ISS-10", "ISS-12"), ("ISS-10", "ISS-13"), ("ISS-12", "ISS-13")}
BLOCKER_EDGES = {("ISS-20", "ISS-10"), ("ISS-21", "ISS-10"), ("ISS-20", "ISS-21"), ("ISS-20", "ISS-12")}
COBLOCKER_EDGES = {("ISS-14", "ISS-13")}  # W, the other blocker of downstream Z
LEGEND = re.compile(r"Arrow: A blocks B\. (\d+) BLOCKS links, all drawn\.")


@pytest.fixture
def world(graph):
    api = graph.api
    for slug, name in (("ISS-10", "Scope ticket"), ("ISS-11", "Downstream X"), ("ISS-12", "Downstream Y"),
                       ("ISS-13", "Downstream Z"), ("ISS-14", "Unrelated W"), ("ISS-15", "After Z"),
                       ("ISS-20", "Blocker one"), ("ISS-21", "Blocker two")):
        api.tickets[slug] = (name, "Lee", "TODO")
    api.children["PRD-7"] = ["ISS-10"]
    api.blocks.extend([("ISS-10", "ISS-11"), ("ISS-10", "ISS-12"), ("ISS-10", "ISS-13"), ("ISS-12", "ISS-13"),
                       ("ISS-14", "ISS-13"), ("ISS-13", "ISS-15"),
                       ("ISS-20", "ISS-10"), ("ISS-21", "ISS-10"), ("ISS-20", "ISS-21"), ("ISS-20", "ISS-12")])
    return graph


def edges_of(cfg):
    return {(e["from"], e["to"]) for e in cfg["edges"]}


def upstream(edges, ticket):
    """The chain a pinned ticket lights up in purple: everything that blocks it, transitively."""
    seen, todo = set(), [ticket]
    while todo:
        current = todo.pop()
        for s, d in edges:
            if d == current and s not in seen:
                seen.add(s)
                todo.append(s)
    return seen


def legend_count(text):
    match = LEGEND.search(text)
    assert match, "the legend states the BLOCKS link count"
    return int(match.group(1))


def drawn_edges(text):
    """BLOCKS arrows in the page; the page's hover chains are built from these paths."""
    return set(re.findall(r'<path class="edge(?: open)?" data-from="([^"]+)" data-to="([^"]+)"', text))


@pytest.mark.parametrize(("depth", "expected"), [("1", SCOPE_EDGES | BLOCKER_EDGES | COBLOCKER_EDGES),
                                                 ("all", SCOPE_EDGES | BLOCKER_EDGES | COBLOCKER_EDGES),
                                                 ("0", SCOPE_EDGES)])
def test_links_between_drawn_tickets_outside_the_scope_are_drawn(world, tmp_path, depth, expected):
    page = tmp_path / "graph.html"

    new_graph(world, "PRD-7", output=page, outside_depth=depth)

    cfg = embedded(world, page, "prd-7")
    text = page.read_text(encoding="utf-8")
    edges = edges_of(cfg)
    assert edges == expected
    assert drawn_edges(text) == edges
    assert {"ISS-10", "ISS-12"} <= upstream(edges, "ISS-13")
    assert legend_count(text) == len(edges)
    tickets = {n["id"] for n in cfg["nodes"] if not n.get("root")}
    # Only links are added; the tickets drawn are the ones the scope reaches, as before.
    assert "ISS-15" not in tickets
    assert ("ISS-14" in tickets) == (depth != "0")
    assert tickets == {x for e in expected for x in e}
    # Each drawn ticket's links, and the root's, are read once, and nothing outside the graph is queried.
    assert sorted(world.api.link_queries) == sorted(tickets | {"PRD-7"})


def test_a_refresh_from_the_page_draws_a_new_link_between_downstream_tickets(world, helper, tmp_path):
    world.api.blocks.remove(("ISS-12", "ISS-13"))
    page = tmp_path / "graph.html"
    new_graph(world, "PRD-7", output=page)
    assert ("ISS-12", "ISS-13") not in edges_of(embedded(world, page, "prd-7"))
    world.api.blocks.append(("ISS-12", "ISS-13"))

    resp = helper("POST", "/v2/refresh", refresh_body(page, graph_id="prd-7", scope="PRD-7"))

    assert resp.status == 200
    cfg = embedded(world, page, "prd-7")
    text = page.read_text(encoding="utf-8")
    assert edges_of(cfg) == SCOPE_EDGES | BLOCKER_EDGES | COBLOCKER_EDGES
    assert drawn_edges(text) == edges_of(cfg)
    assert "ISS-12" in upstream(edges_of(cfg), "ISS-13")
    assert "new link: ISS-12 blocks ISS-13" in cfg["last_refresh"]["changes"]
    assert legend_count(text) == len(cfg["edges"])


def test_switching_on_the_full_chain_keeps_links_between_drawn_tickets(world, helper, tmp_path):
    page = tmp_path / "graph.html"
    new_graph(world, "PRD-7", output=page, outside_depth="0")
    assert edges_of(embedded(world, page, "prd-7")) == SCOPE_EDGES

    resp = helper("POST", "/v2/refresh", refresh_body(page, graph_id="prd-7", scope="PRD-7", outside="all"))

    assert resp.status == 200
    cfg = embedded(world, page, "prd-7")
    assert edges_of(cfg) == SCOPE_EDGES | BLOCKER_EDGES | COBLOCKER_EDGES
    assert "new link: ISS-20 blocks ISS-12" in cfg["last_refresh"]["changes"]


ROOT_EDGES = {("PRD-7", "ISS-30"), ("ISS-31", "PRD-7")}


@pytest.fixture
def root_world(world):
    api = world.api
    for slug, name in (("ISS-30", "Waits on the PRD"), ("ISS-31", "Blocks the PRD"), ("ISS-32", "Blocks Q")):
        api.tickets[slug] = (name, "Lee", "TODO")
    api.blocks.extend([("PRD-7", "ISS-30"), ("ISS-31", "PRD-7"), ("ISS-32", "ISS-31")])
    return world


@pytest.mark.parametrize(("depth", "expected"), [("0", SCOPE_EDGES | {("PRD-7", "ISS-30")}),
                                                 ("1", SCOPE_EDGES | BLOCKER_EDGES | COBLOCKER_EDGES | ROOT_EDGES),
                                                 ("all", SCOPE_EDGES | BLOCKER_EDGES | COBLOCKER_EDGES | ROOT_EDGES
                                                  | {("ISS-32", "ISS-31")})])
def test_the_root_documents_own_blocks_links_are_drawn(root_world, tmp_path, depth, expected):
    page = tmp_path / "graph.html"

    new_graph(root_world, "PRD-7", output=page, outside_depth=depth)

    cfg = embedded(root_world, page, "prd-7")
    text = page.read_text(encoding="utf-8")
    assert edges_of(cfg) == expected
    assert drawn_edges(text) == expected
    assert legend_count(text) == len(expected)
    root = next(n for n in cfg["nodes"] if n["id"] == "PRD-7")
    assert root.get("root") is True and not root.get("external")
    assert {(e["from"], e["to"]) for e in cfg["produces"]} == {("PRD-7", "ISS-10")}
    outside = {n["id"] for n in cfg["nodes"] if n.get("external")}
    assert "ISS-30" in outside
    assert ("ISS-31" in outside) == (depth != "0")
    assert "PRD-7" in upstream(expected, "ISS-30")
    assert ("ISS-31" in upstream(expected, "PRD-7")) == (depth != "0")


def test_a_refresh_from_the_page_draws_a_new_link_on_the_root(world, helper, tmp_path):
    page = tmp_path / "graph.html"
    new_graph(world, "PRD-7", output=page)
    world.api.tickets["ISS-30"] = ("Waits on the PRD", "Lee", "TODO")
    world.api.blocks.append(("PRD-7", "ISS-30"))

    resp = helper("POST", "/v2/refresh", refresh_body(page, graph_id="prd-7", scope="PRD-7"))

    assert resp.status == 200
    cfg = embedded(world, page, "prd-7")
    assert ("PRD-7", "ISS-30") in edges_of(cfg)
    assert "new link: PRD-7 blocks ISS-30" in cfg["last_refresh"]["changes"]
    assert "ISS-30 added (Waits on the PRD, Lee, TODO)" in cfg["last_refresh"]["changes"]


@pytest.fixture
def folded_world(graph):
    """Two PRD tickets, a downstream dependent, and a child outside the graph."""
    api = graph.api
    api.children["PRD-9"] = ["ISS-1", "ISS-2"]
    api.tickets["ISS-2"] = ("Folded work", "Pat", "DONE")
    api.blocks = [("ISS-1", "ISS-2"), ("ISS-1", "ISS-3"), ("ISS-2", "ISS-3")]
    return graph


def test_refresh_draws_ticket_lineage_alongside_blocks(folded_world, helper, tmp_path):
    page = tmp_path / "graph.html"
    new_graph(folded_world, "PRD-9", output=page)
    folded_world.api.children["ISS-1"] = ["ISS-2", "ISS-4"]
    folded_world.api.children["ISS-2"] = ["ISS-3"]  # Outside the PRD, drawn because of BLOCKS.

    resp = helper("POST", "/v2/refresh", refresh_body(page))

    assert resp.status == 200
    cfg = embedded(folded_world, page, "prd-9")
    text = page.read_text(encoding="utf-8")
    produces = {(e["from"], e["to"]) for e in cfg["produces"]}
    assert produces == {("PRD-9", "ISS-1"), ("PRD-9", "ISS-2"), ("ISS-1", "ISS-2"), ("ISS-2", "ISS-3")}
    assert {n["id"] for n in cfg["nodes"]} == {"PRD-9", "ISS-1", "ISS-2", "ISS-3"}
    assert "new link: ISS-1 produces ISS-2" in cfg["last_refresh"]["changes"]
    assert drawn_edges(text) == edges_of(cfg) == set(folded_world.api.blocks)
    assert legend_count(text) == len(folded_world.api.blocks)
    paths = {(cls, parent, child): path for cls, parent, child, path in re.findall(
        r'<path class="(edge[^"]*)" data-from="([^"]+)" data-to="([^"]+)" d="([^"]+)"', text
    )}
    for parent, child, blocks_class in (("ISS-1", "ISS-2", "edge open"), ("ISS-2", "ISS-3", "edge")):
        assert paths["edge produces", parent, child] != paths[blocks_class, parent, child]


@pytest.mark.parametrize("depth", ["1", "all"])
def test_a_downstream_tickets_other_blocker_is_drawn_and_not_followed(world, tmp_path, depth):
    # The scope blocks Z (ISS-13) and W (ISS-14), outside the scope, also blocks Z. U (ISS-16) blocks W.
    world.api.tickets["ISS-16"] = ("Blocks W", "Lee", "TODO")
    world.api.blocks.append(("ISS-16", "ISS-14"))
    page = tmp_path / "graph.html"

    new_graph(world, "PRD-7", output=page, outside_depth=depth)

    cfg = embedded(world, page, "prd-7")
    text = page.read_text(encoding="utf-8")
    w = next(n for n in cfg["nodes"] if n["id"] == "ISS-14")
    assert w.get("external") is True
    assert ("ISS-14", "ISS-13") in edges_of(cfg)
    assert ("ISS-14", "ISS-13") in drawn_edges(text)
    assert "ISS-14" in upstream(edges_of(cfg), "ISS-13")
    # Nothing is followed from W: its own blocker U is not drawn, and U's links are never read.
    assert "ISS-16" not in {n["id"] for n in cfg["nodes"]}
    assert "ISS-16" not in world.api.link_queries
    assert world.api.link_queries.count("ISS-14") == 1


def test_a_downstream_tickets_other_blocker_is_left_out_with_outside_blockers_off(world, tmp_path):
    page = tmp_path / "graph.html"

    new_graph(world, "PRD-7", output=page, outside_depth="0")

    cfg = embedded(world, page, "prd-7")
    assert "ISS-14" not in {n["id"] for n in cfg["nodes"]}
    assert ("ISS-10", "ISS-13") in edges_of(cfg)
