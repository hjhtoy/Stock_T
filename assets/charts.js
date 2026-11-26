(function (global) {
  "use strict";

  const escape = (value) => String(value ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const price = (value) => Number(value).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 4, useGrouping: false });

  function render(stock, series, status) {
    const date = series?.date || "";
    const title = `<figcaption><span>分时走势</span><span>${escape(date)}${status === "loading" && series ? " · 更新中" : ""}${status === "error" && series ? " · 上次数据" : ""}</span></figcaption>`;
    if (!series?.points?.length) {
      const message = status === "loading" ? "正在加载分时数据…" : status === "error" ? "分时数据暂不可用" : "暂无分时数据";
      return `<figure class="intraday-chart">${title}<div class="chart-empty">${message}${status === "error" ? '<button type="button" class="btn btn-ghost chart-retry" data-action="refresh-chart">重试</button>' : ""}</div></figure>`;
    }
    const points = series.points;
    const previous = stock.quote?.previousClose;
    const values = points.map((point) => point.price);
    if (previous > 0) values.push(previous);
    let low = Math.min(...values), high = Math.max(...values);
    const padding = Math.max((high - low) * 0.12, high * 0.0005, 0.0001);
    low -= padding; high += padding;
    const start = points[0].minute, duration = Math.max(points.at(-1).minute - start, 1);
    const x = (point) => ((point.minute - start) / duration) * 600;
    const y = (value) => 160 - ((value - low) / (high - low)) * 160;
    let path = "";
    points.forEach((point, index) => {
      // Leave gaps for breaks in trading instead of inventing intermediate ticks.
      path += `${index === 0 || point.minute - points[index - 1].minute > 15 ? "M" : "L"}${x(point).toFixed(2)},${y(point.price).toFixed(2)} `;
    });
    const last = points.at(-1);
    const tone = last.price >= (previous || points[0].price) ? "is-up" : "is-down";
    const ticks = [0, 1 / 3, 2 / 3, 1].map((fraction) => {
      const minute = Math.round(start + duration * fraction);
      return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
    });
    const description = `${stock.name}，${date}分时走势，从${points[0].time}的${price(points[0].price)}到${last.time}的${price(last.price)}`;
    const axisPrice = (value) => Math.abs(value) >= 1 ? value.toFixed(2) : price(value);
    return `<figure class="intraday-chart">${title}
      <div class="chart-frame ${tone}">
        <div class="chart-plot" data-chart-symbol="${escape(stock.symbol)}" data-price-low="${low}" data-price-high="${high}">
          <svg viewBox="0 0 600 160" preserveAspectRatio="none" role="img" aria-label="${escape(description)}">
            <path class="chart-grid" d="M0,1H600 M0,80H600 M0,159H600" />
            ${previous > 0 ? `<path class="chart-reference" d="M0,${y(previous).toFixed(2)}H600" />` : ""}
            <path class="chart-line" d="${path}" />
            <circle cx="${x(last).toFixed(2)}" cy="${y(last.price).toFixed(2)}" r="2.5" fill="currentColor" />
          </svg>
          <div class="chart-crosshair" hidden></div>
          <div class="chart-crosshair-horizontal" hidden></div>
          <output class="chart-price-label" hidden></output>
          <output class="chart-tooltip" hidden></output>
        </div>
        <div class="chart-y-axis" aria-hidden="true"><span>${axisPrice(high)}</span><span>${axisPrice((high + low) / 2)}</span><span>${axisPrice(low)}</span></div>
        <div class="chart-x-axis" aria-hidden="true">${ticks.map((tick) => `<span>${tick}</span>`).join("")}</div>
      </div>
    </figure>`;
  }

  function inspect(series, fraction) {
    const points = series?.points;
    if (!points?.length) return null;
    const target = points[0].minute + Math.max(0, Math.min(1, fraction)) * (points.at(-1).minute - points[0].minute);
    return points.reduce((nearest, point) => Math.abs(point.minute - target) < Math.abs(nearest.minute - target) ? point : nearest);
  }

  global.StockCharts = { render, inspect, price };
})(globalThis);
