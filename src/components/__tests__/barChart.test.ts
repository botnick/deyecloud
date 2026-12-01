import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { BarChart } from "../Chart";

const widths = (html: string) => [...html.matchAll(/<rect[^>]*width="([-\d.]+)"/g)].map((m) => Number(m[1]));

describe("BarChart bar width", () => {
  // Owner screenshot 2 Dec: November (30 days) gen+use overview showed axes but no bars.
  for (const n of [28, 30, 31, 12]) {
    for (const k of [1, 2]) {
      it(`${n} slots x ${k} series → every bar has positive width`, () => {
        const labels = Array.from({ length: n }, (_, i) => String(i + 1));
        const series = Array.from({ length: k }, () => ({ color: "red", data: labels.map((_, i) => i + 1) }));
        const w = widths(renderToStaticMarkup(createElement(BarChart, { labels, series })));
        expect(w).toHaveLength(n * k);
        for (const x of w) expect(x).toBeGreaterThan(1);
      });
    }
  }
});
