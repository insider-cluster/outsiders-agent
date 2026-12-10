package org.outsiders.agent.storage;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;
import org.hibernate.annotations.Immutable;
import org.hibernate.annotations.JdbcTypeCode;
import org.hibernate.type.SqlTypes;
import org.outsiders.agent.rules.Purchase;

@Entity
@Table(name = "purchases")
@Immutable
class PurchaseRow {
    @Id
    private String id;
    private String accession;
    private String filed;
    private String issuerCik;
    private String issuerName;
    private String ticker;
    private String ownerCik;
    private String ownerName;
    private String role;
    private String officerTitle;
    private int isDirector;
    private int isOfficer;
    private int isTenPercent;
    private String tradeDate;
    private String code;
    private double shares;
    private double price;
    private String acquiredDisposed;
    private double sharesAfter;
    @JdbcTypeCode(SqlTypes.JSON)
    private Purchase.Ownership ownershipJson;
    @Column(name = "plan_10b5_1")
    private int planFlag;
    private String market;
    private double value;
    private Double stakeChangePct;

    protected PurchaseRow() {
    }

    Purchase toPurchase() {
        return new Purchase(accession, filed, issuerCik, issuerName, ticker, ownerCik, ownerName, role, officerTitle,
                isDirector == 1, isOfficer == 1, isTenPercent == 1, tradeDate, code, shares, price, acquiredDisposed,
                sharesAfter, ownershipJson, planFlag == 1, market, value, stakeChangePct);
    }
}
